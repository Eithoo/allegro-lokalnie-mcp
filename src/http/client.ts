/**
 * @fileoverview Resilient HTTP/2 client with Chrome TLS fingerprint impersonation,
 * CookieJar persistence, SSRF/DNS protection, serialized pacing, and per-domain
 * WAF circuit-breaker cooldown for `allegro-lokalnie-mcp`.
 */

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIPv4, isIPv6, type LookupFunction } from 'node:net';
import { gotScraping } from 'got-scraping';
import { DEFAULT_DOMAIN, getDomainConfig, type LokalnieDomain } from '../config/domains.js';
import { maskProxyUrl, redactSensitiveText } from '../utils/redact.js';
import { logger } from '../utils/logger.js';
import { LokalnieCookieJar } from './cookie-jar.js';
import {
  LokalnieApiError,
  LokalnieError,
  LokalnieWafError,
  type LokalnieWafErrorDetails,
  type RetryAfterSource,
  type WafChallengeMarker,
} from './errors.js';

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_WAF_COOLDOWN_MS = 5 * 60_000;
export const DEFAULT_WAF_COOLDOWN_STEPS_MS = [30_000, 120_000, 300_000] as const;
export const DEFAULT_MAX_SOCKETS = 2;
export const DEFAULT_MAX_FREE_SOCKETS = 2;
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 900;
export const DEFAULT_MAX_REQUESTS_PER_MINUTE = 20;
export const MAX_MANUAL_REDIRECTS = 3;
export const MIN_HTTP_TIMEOUT_MS = 1_000;
export const MAX_HTTP_TIMEOUT_MS = 120_000;
export const MAX_HOST_PACING_ENTRIES = 256;
export const HOST_PACING_IDLE_TTL_MS = 5 * 60_000;

const MAX_PACING_WAIT_MS = 30_000;
const SENSITIVE_CROSS_ORIGIN_HEADERS: ReadonlySet<string> = new Set([
  'cookie',
  'x-csrf-token',
  'authorization',
  'proxy-authorization',
  'origin',
  'referer',
]);

const DEFAULT_PACING_JITTER_MS = 300;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MIN_WAF_RETRY_AFTER_MS = 5_000;
const MAX_WAF_RETRY_AFTER_MS = 600_000;
const MAX_UPSTREAM_RETRY_AFTER_LENGTH = 128;
const MAX_TIMER_MS = 2_147_483_647;

export const TRANSIENT_STATUS_CODES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

export const TRANSIENT_NETWORK_ERRORS: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'EPIPE',
]);

/**
 * Post-v1 Cloud VPS extension seam for dynamic residential proxy rotation.
 */
export interface ProxyResolver {
  resolveProxyUrl(context: {
    domain: LokalnieDomain;
    attempt: number;
  }): Promise<string | undefined> | string | undefined;
}

export type SessionRefreshReason = 'missing' | 'expired' | 'unauthorized' | 'revoked' | 'waf';

export interface SessionRefreshResult {
  readonly credential: string;
  readonly userAgent?: string;
  readonly expiresAtMs?: number;
}

/**
 * Post-v1 extension seam for unattended credential-based session refresh.
 */
export interface SessionRefreshProvider {
  refreshSession(context: {
    domain: LokalnieDomain;
    reason: SessionRefreshReason;
  }): Promise<string | SessionRefreshResult | undefined>;
}

/**
 * Metadata from the HTTP response that triggered a `CookieUpdateListener` invocation.
 */
export interface CookieUpdateMeta {
  readonly statusCode: number;
  readonly body?: string;
}

/**
 * Callback invoked after `Set-Cookie` headers update the in-memory CookieJar.
 */
export type CookieUpdateListener = (
  domain: LokalnieDomain,
  cookies: Record<string, string>,
  changedNames: string[],
  meta?: CookieUpdateMeta
) => Promise<void> | void;

/**
 * Decision returned by a `CookieIngestGuard` controlling whether response cookies
 * are ingested into the in-memory CookieJar.
 */
export type CookieIngestDecision =
  | boolean
  | {
      readonly allow: boolean;
      readonly blockedCookieNames?: ReadonlySet<string>;
      readonly preventDeletionCookieNames?: ReadonlySet<string>;
    };

/**
 * Pre-validation hook evaluated before response `Set-Cookie` headers mutate the CookieJar.
 */
export type CookieIngestGuard = (
  domain: LokalnieDomain,
  meta: CookieUpdateMeta
) => CookieIngestDecision | Promise<CookieIngestDecision>;

export interface HttpRequestOptions {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  domain?: LokalnieDomain;
  searchParams?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  json?: unknown;
  form?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  followRedirect?: boolean;
  /** Explicitly enables or disables the manual redirect hop loop (defaults to `validateRedirectUrl !== undefined`). */
  manualRedirects?: boolean;
  /** When true (and followRedirect === false without manualRedirects), returns 3xx responses instead of throwing. */
  allowRedirectResponse?: boolean;
  maxBytes?: number;
  validateRedirectUrl?: (url: string) => void;
  enforcePublicIp?: boolean;
  /** Skip attaching/ingesting CookieJar cookies for isolated public CDN requests. */
  skipCookies?: boolean;
  /** Bypass pre-request WAF cooldown check (e.g., explicit `--probe-network` diagnostics). */
  bypassWafCheck?: boolean;
  /** Do not trip the domain-wide WAF circuit breaker if this request encounters a challenge. */
  skipWafBreakerTrip?: boolean;
  /** Optional AbortSignal to cancel pacing waits, sleep timers, and transport requests. */
  signal?: AbortSignal;
}

export interface RawHttpResponse {
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody?: Buffer | Uint8Array;
  url?: string;
}

export interface FetchedImageResult {
  readonly url: string;
  readonly base64: string;
  readonly mimeType: string;
  readonly byteLength: number;
}

export type HttpRequester = (options: Record<string, unknown>) => Promise<RawHttpResponse>;

export interface LokalnieHttpClientConfig {
  timeoutMs?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  minRequestIntervalMs?: number;
  maxRequestsPerMinute?: number;
  maxSockets?: number;
  maxFreeSockets?: number;
  keepAlive?: boolean;
  proxyUrl?: string;
  proxyResolver?: ProxyResolver;
  sessionRefreshProvider?: SessionRefreshProvider;
  cookieUpdateListener?: CookieUpdateListener;
  cookieIngestGuard?: CookieIngestGuard;
  wafCooldownMs?: number;
  wafCooldownStepsMs?: readonly number[];
  maxResponseBytes?: number;
  maxImageBytes?: number;
  rejectUnauthorized?: boolean;
  cookieJar?: LokalnieCookieJar;
  requester?: HttpRequester;
}

export interface WafStatus {
  readonly domain: LokalnieDomain;
  readonly blocked: boolean;
  readonly blockedUntil?: string;
  readonly retryAfterMs?: number;
  readonly strikeCount?: number;
  readonly lastStatusCode?: number;
  readonly lastMarker?: WafChallengeMarker;
  readonly lastRetryAfterSource?: RetryAfterSource;
  readonly lastUpstreamRetryAfter?: string;
  readonly lastBlockedAt?: string;
}

export interface RateLimitStatus {
  readonly domain: LokalnieDomain;
  readonly minRequestIntervalMs: number;
  readonly maxRequestsPerMinute: number;
  readonly recentRequestsInWindow: number;
  readonly queuedRequests: number;
}

/**
 * Detects Allegro WAF / DataDome / captcha interstitial responses (`403` HTML/captcha,
 * `429` captcha, or `HTTP 200` `allegrocaptcha` / DataDome interstitials) and identifies
 * the matching diagnostic marker.
 */
export function detectWafChallenge(
  statusCode: number,
  body: string
): { reason: string; marker: WafChallengeMarker } | undefined {
  const lower = body.toLowerCase();

  if (lower.includes('allegrocaptcha')) {
    return {
      reason: `WAF/CAPTCHA marker detected on HTTP ${statusCode}`,
      marker: 'allegrocaptcha',
    };
  }
  if (lower.includes('captcha-delivery')) {
    return {
      reason: `WAF/CAPTCHA marker detected on HTTP ${statusCode}`,
      marker: 'captcha-delivery',
    };
  }
  if (lower.includes('datadome')) {
    return {
      reason: `WAF/CAPTCHA marker detected on HTTP ${statusCode}`,
      marker: 'datadome',
    };
  }
  if (lower.includes('dd=') && lower.includes('geo.captcha')) {
    return {
      reason: `WAF/CAPTCHA marker detected on HTTP ${statusCode}`,
      marker: 'geo-captcha',
    };
  }

  if (
    statusCode === 403 &&
    /<!doctype html|<html|<head>|<title>access denied<\/title>|reference-number/i.test(body)
  ) {
    return {
      reason: 'HTML challenge on HTTP 403',
      marker: 'html_403_challenge',
    };
  }

  return undefined;
}

/**
 * Detects Allegro WAF / DataDome / captcha interstitial responses (`403` HTML/captcha,
 * `429` captcha, or `HTTP 200` `allegrocaptcha` / DataDome interstitials).
 */
export function isWafChallengeResponse(statusCode: number, body: string): string | undefined {
  return detectWafChallenge(statusCode, body)?.reason;
}

export function isTransientNetworkError(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || seen.has(error)) {
    return false;
  }
  seen.add(error);

  if (error instanceof LokalnieApiError || error instanceof LokalnieWafError) {
    return false;
  }

  const err = error as {
    code?: string;
    name?: string;
    message?: string;
    cause?: unknown;
  };

  if (typeof err.code === 'string' && TRANSIENT_NETWORK_ERRORS.has(err.code.toUpperCase())) {
    return true;
  }

  if (err.name === 'TimeoutError') {
    return true;
  }

  if (typeof err.message === 'string') {
    const msg = err.message.toUpperCase();
    for (const code of TRANSIENT_NETWORK_ERRORS) {
      if (msg.includes(code)) {
        return true;
      }
    }
    if (
      /network\s*(?:timeout|error|offline)|socket\s*hang\s*up|connection\s*(?:reset|refused|closed|timeout)/i.test(
        err.message
      )
    ) {
      return true;
    }
  }

  if (err.cause) {
    return isTransientNetworkError(err.cause, seen);
  }

  return false;
}

function parseIpv6Hextets(address: string): number[] | undefined {
  if (address.includes('%')) {
    return undefined;
  }

  let addr = address;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const ipv4Part = addr.slice(lastColon + 1);
    if (!isIPv4(ipv4Part)) {
      return undefined;
    }
    const octets = ipv4Part.split('.').map(Number);
    const high = ((octets[0]! << 8) | octets[1]!).toString(16);
    const low = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, lastColon)}:${high}:${low}`;
  }

  const parts = addr.split('::');
  if (parts.length > 2) {
    return undefined;
  }

  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const totalProvided = head.length + tail.length;
  if ((parts.length === 1 && totalProvided !== 8) || (parts.length === 2 && totalProvided >= 8)) {
    return undefined;
  }

  const missing = 8 - totalProvided;
  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  const hextets: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) {
      return undefined;
    }
    hextets.push(Number.parseInt(group, 16));
  }
  return hextets;
}

function isDisallowedIpv4(hostname: string): boolean {
  const octets = hostname.split('.').map(Number);
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    return true;
  }
  const [a, b, c] = octets as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function isDisallowedIpv6(hostname: string): boolean {
  if (hostname.startsWith('::ffff:')) {
    return true;
  }
  const hextets = parseIpv6Hextets(hostname);
  if (!hextets) {
    return true;
  }

  const allZeroExceptLast =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;
  if (allZeroExceptLast) {
    return true;
  }
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return true;
  }
  if (
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    ((hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0) ||
      hextets[2] === 0x0001)
  ) {
    return true;
  }
  if (hextets[0] === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0) {
    return true;
  }
  if (
    hextets[0] === 0x2001 &&
    (hextets[1] === 0 ||
      (hextets[1] === 0x0002 && hextets[2] === 0) ||
      hextets[1] === 0x0db8)
  ) {
    return true;
  }
  const first = hextets[0]!;
  return (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xffc0) === 0xfec0 ||
    (first & 0xff00) === 0xff00
  );
}

function normalizeBareHostname(rawHostname: string): string {
  const lower = rawHostname.trim().toLowerCase();
  const unwrapped = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  return unwrapped.replace(/\.+$/, '');
}

function assertPublicHostnameAndLiteralIp(parsed: URL): void {
  const hostname = normalizeBareHostname(parsed.hostname);

  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new LokalnieError(
      `Disallowed internal hostname "${parsed.hostname}".`,
      'INVALID_PARAMETERS'
    );
  }

  if (isIPv4(hostname)) {
    if (isDisallowedIpv4(hostname)) {
      throw new LokalnieError(
        `Disallowed non-global or reserved IPv4 host "${parsed.hostname}".`,
        'INVALID_PARAMETERS'
      );
    }
  } else if (isIPv6(hostname) || hostname.includes(':')) {
    if (isDisallowedIpv6(hostname)) {
      throw new LokalnieError(
        `Disallowed non-global or reserved IPv6 host "${parsed.hostname}".`,
        'INVALID_PARAMETERS'
      );
    }
  }
}

/**
 * Validates that an image URL uses HTTPS on default port without embedded credentials
 * and does not target localhost, internal hosts, or non-global/reserved IP ranges.
 */
export function validateImageUrl(rawUrl: string): URL {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new LokalnieError('Image URL must be a non-empty HTTPS URL.', 'INVALID_PARAMETERS');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LokalnieError(`Invalid image URL: "${trimmed}"`, 'INVALID_PARAMETERS');
  }

  if (parsed.protocol !== 'https:') {
    throw new LokalnieError(
      `Unsupported protocol "${parsed.protocol}" for image URL. Only HTTPS is allowed.`,
      'INVALID_PARAMETERS'
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new LokalnieError(
      'Embedded credentials are not allowed in image URLs.',
      'INVALID_PARAMETERS'
    );
  }

  if (parsed.port !== '' && parsed.port !== '443') {
    throw new LokalnieError(
      `Non-standard port "${parsed.port}" is not allowed in image URLs.`,
      'INVALID_PARAMETERS'
    );
  }

  assertPublicHostnameAndLiteralIp(parsed);
  return parsed;
}

function isDisallowedResolvedIp(rawIp: string): boolean {
  const normalized = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) {
    return true;
  }
  if (isIPv4(normalized)) {
    return isDisallowedIpv4(normalized);
  }
  if (isIPv6(normalized) || normalized.includes(':')) {
    return isDisallowedIpv6(normalized);
  }
  return true;
}

function findLokalnieErrorInChain(
  error: unknown,
  seen = new Set<unknown>()
): LokalnieError | undefined {
  if (!error || typeof error !== 'object' || seen.has(error)) {
    return undefined;
  }
  seen.add(error);
  if (error instanceof LokalnieError) {
    return error;
  }
  const withCause = error as { cause?: unknown };
  return withCause.cause ? findLokalnieErrorInChain(withCause.cause, seen) : undefined;
}

export type DnsLookupFn = typeof dns.lookup;

export type DnsLookupAllFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookupAll: DnsLookupAllFn = (hostname, options) =>
  dns.promises.lookup(hostname, options);

/**
 * Creates a `net.LookupFunction` wrapper rejecting any resolved private/reserved IP.
 */
export function createSafeDnsLookup(baseLookup: DnsLookupFn = dns.lookup): LookupFunction {
  return ((
    hostname: string,
    optionsOrCallback:
      | number
      | dns.LookupOptions
      | ((
          err: NodeJS.ErrnoException | null,
          address: string | dns.LookupAddress[],
          family?: number
        ) => void),
    maybeCallback?: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number
    ) => void
  ) => {
    const callback =
      typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!;
    const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;

    (
      baseLookup as (
        hostname: string,
        options: dns.LookupOptions,
        callback: (
          err: NodeJS.ErrnoException | null,
          address: string | dns.LookupAddress[],
          family?: number
        ) => void
      ) => void
    )(
      hostname,
      options as dns.LookupOptions,
      (
        err: NodeJS.ErrnoException | null,
        address: string | dns.LookupAddress[],
        family?: number
      ) => {
        if (err) {
          callback(err, address, family);
          return;
        }

        if (Array.isArray(address)) {
          if (address.length === 0) {
            callback(
              new LokalnieError(
                `DNS lookup for "${hostname}" returned no IP addresses.`,
                'INVALID_PARAMETERS'
              ) as unknown as NodeJS.ErrnoException,
              []
            );
            return;
          }
          for (const entry of address) {
            if (!entry?.address || isDisallowedResolvedIp(entry.address)) {
              callback(
                new LokalnieError(
                  `Disallowed resolved IP address "${String(entry?.address ?? '')}" for host "${hostname}".`,
                  'INVALID_PARAMETERS'
                ) as unknown as NodeJS.ErrnoException,
                []
              );
              return;
            }
          }
          callback(null, address);
          return;
        }

        if (typeof address !== 'string' || isDisallowedResolvedIp(address)) {
          callback(
            new LokalnieError(
              `Disallowed resolved IP address "${String(address)}" for host "${hostname}".`,
              'INVALID_PARAMETERS'
            ) as unknown as NodeJS.ErrnoException,
            ''
          );
          return;
        }

        callback(null, address, family);
      }
    );
  }) as LookupFunction;
}

function parseDestinationUrl(rawUrl: string | URL): URL {
  if (rawUrl instanceof URL) {
    return rawUrl;
  }
  try {
    return new URL(rawUrl);
  } catch {
    throw new LokalnieError(`Invalid target URL: "${String(rawUrl)}"`, 'INVALID_PARAMETERS');
  }
}

/**
 * Resolves all DNS addresses for `rawUrl` and rejects non-global/private/reserved IPs.
 */
export async function validateResolvedHostIps(
  rawUrl: string | URL,
  lookupAll: DnsLookupAllFn = defaultDnsLookupAll,
  timeoutMs?: number
): Promise<void> {
  const parsed = parseDestinationUrl(rawUrl);
  assertPublicHostnameAndLiteralIp(parsed);

  const hostname = normalizeBareHostname(parsed.hostname);
  if (isIPv4(hostname) || isIPv6(hostname)) {
    return;
  }

  let resolved: Array<{ address: string; family: number }>;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
      if (timeoutMs <= 0) {
        throw Object.assign(new Error(`DNS resolution timed out for "${parsed.hostname}"`), {
          name: 'TimeoutError',
          code: 'ETIMEDOUT',
        });
      }
      const lookupPromise = lookupAll(hostname, { all: true });
      lookupPromise.catch(() => undefined);
      resolved = await Promise.race([
        lookupPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              Object.assign(
                new Error(
                  `DNS resolution exceeded ${timeoutMs}ms timeout for "${parsed.hostname}"`
                ),
                { name: 'TimeoutError', code: 'ETIMEDOUT' }
              )
            );
          }, timeoutMs);
        }),
      ]);
    } else {
      resolved = await lookupAll(hostname, { all: true });
    }
  } catch (error) {
    if (error instanceof LokalnieError) {
      throw error;
    }
    const errWithMeta = error as { name?: string; code?: string };
    if (errWithMeta?.name === 'TimeoutError' || errWithMeta?.code === 'ETIMEDOUT') {
      throw error;
    }
    throw new LokalnieError(
      `Failed to resolve host "${parsed.hostname}": ${
        error instanceof Error ? error.message : String(error)
      }`,
      'INVALID_PARAMETERS',
      { cause: error }
    );
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new LokalnieError(
      `DNS lookup for "${parsed.hostname}" returned no IP addresses.`,
      'INVALID_PARAMETERS'
    );
  }

  for (const entry of resolved) {
    if (!entry?.address || isDisallowedResolvedIp(entry.address)) {
      throw new LokalnieError(
        `Host "${parsed.hostname}" resolved to disallowed IP address "${String(entry?.address ?? '')}".`,
        'INVALID_PARAMETERS'
      );
    }
  }
}

class OversizedTransientResponseError extends LokalnieApiError {
  public readonly headers?: Record<string, string | string[] | undefined>;

  constructor(
    message: string,
    statusCode: number,
    url: string,
    headers?: Record<string, string | string[] | undefined>,
    options?: ErrorOptions
  ) {
    super(message, statusCode, url, undefined, options);
    this.headers = headers;
  }
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function hasHeader(headers: Record<string, string>, targetName: string): boolean {
  const lower = targetName.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

const DEFAULT_BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

interface GotNativeResponse {
  statusCode?: number;
  headers?: Record<string, string | string[] | undefined>;
  on?(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

interface GotCancelableRequest<T> extends Promise<T> {
  cancel(reason?: string): void;
  on(
    event: 'request',
    listener: (clientRequest: {
      prependOnceListener?(
        event: 'response',
        listener: (response: GotNativeResponse) => void
      ): unknown;
      once(
        event: 'response',
        listener: (response: GotNativeResponse) => void
      ): unknown;
    }) => void
  ): this;
  on(
    event: 'response',
    listener: (response: {
      statusCode?: number;
      headers?: Record<string, string | string[] | undefined>;
    }) => void
  ): this;
  on(
    event: 'downloadProgress',
    listener: (progress: { transferred: number; total?: number }) => void
  ): this;
}

const defaultGotScrapingRequester: HttpRequester = async (
  opts: Record<string, unknown>
): Promise<RawHttpResponse> => {
  const {
    maxBytes: rawMaxBytes,
    validateRedirectUrl: rawValidateRedirectUrl,
    enforcePublicIp: rawEnforcePublicIp,
    ...gotOpts
  } = opts;

  const maxBytes =
    typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes) && rawMaxBytes > 0
      ? rawMaxBytes
      : undefined;
  const validateRedirectUrl =
    typeof rawValidateRedirectUrl === 'function'
      ? (rawValidateRedirectUrl as (url: string) => void)
      : undefined;
  const enforcePublicIp = rawEnforcePublicIp === true;
  const proxyUrl = typeof gotOpts.proxyUrl === 'string' && gotOpts.proxyUrl ? gotOpts.proxyUrl : undefined;
  const timeoutConfig =
    gotOpts.timeout && typeof gotOpts.timeout === 'object'
      ? { ...(gotOpts.timeout as Record<string, unknown>) }
      : undefined;
  const rawTimeoutMs = timeoutConfig?.request;
  const requestDeadlineAt =
    typeof rawTimeoutMs === 'number' && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? Date.now() + rawTimeoutMs
      : undefined;

  if (enforcePublicIp) {
    const initialTargetUrl = parseDestinationUrl(String(gotOpts.url ?? ''));
    assertPublicHostnameAndLiteralIp(initialTargetUrl);

    gotOpts.http2 = false;
    gotOpts.useHeaderGenerator = false;
    gotOpts.dnsLookup = createSafeDnsLookup();

    const currentHeaders =
      gotOpts.headers && typeof gotOpts.headers === 'object'
        ? { ...(gotOpts.headers as Record<string, string>) }
        : {};
    const hasUserAgent = Object.keys(currentHeaders).some(
      (key) => key.toLowerCase() === 'user-agent'
    );
    if (!hasUserAgent) {
      currentHeaders['User-Agent'] = DEFAULT_BROWSER_USER_AGENT;
    }
    gotOpts.headers = currentHeaders;

    if (proxyUrl) {
      const remainingPreflightMs =
        requestDeadlineAt !== undefined ? requestDeadlineAt - Date.now() : undefined;
      await validateResolvedHostIps(initialTargetUrl, defaultDnsLookupAll, remainingPreflightMs);
      if (requestDeadlineAt !== undefined) {
        const remainingRequestMs = requestDeadlineAt - Date.now();
        if (remainingRequestMs <= 0) {
          throw Object.assign(
            new Error(`Request timeout exceeded during DNS preflight for "${initialTargetUrl.hostname}"`),
            { name: 'TimeoutError', code: 'ETIMEDOUT' }
          );
        }
        gotOpts.timeout = {
          ...timeoutConfig,
          request: remainingRequestMs,
        };
      }
    }
  }

  let redirectValidationError: unknown;
  if (validateRedirectUrl || enforcePublicIp) {
    const existingHooks =
      gotOpts.hooks && typeof gotOpts.hooks === 'object'
        ? (gotOpts.hooks as Record<string, unknown>)
        : {};
    const existingBeforeRedirect = Array.isArray(existingHooks.beforeRedirect)
      ? existingHooks.beforeRedirect
      : [];
    gotOpts.hooks = {
      ...existingHooks,
      beforeRedirect: [
        ...existingBeforeRedirect,
        async (updatedOptions: { url?: URL; timeout?: { request?: number } }) => {
          const target = updatedOptions.url?.toString() ?? '';
          try {
            if (validateRedirectUrl) {
              validateRedirectUrl(target);
            }
            if (enforcePublicIp) {
              const targetUrl = parseDestinationUrl(target);
              assertPublicHostnameAndLiteralIp(targetUrl);
              if (proxyUrl) {
                const remainingMs =
                  requestDeadlineAt !== undefined ? requestDeadlineAt - Date.now() : undefined;
                await validateResolvedHostIps(targetUrl, defaultDnsLookupAll, remainingMs);
                if (requestDeadlineAt !== undefined) {
                  const remainingAfterDnsMs = requestDeadlineAt - Date.now();
                  if (remainingAfterDnsMs <= 0) {
                    throw Object.assign(
                      new Error(
                        `Request timeout exceeded before redirect to "${targetUrl.hostname}"`
                      ),
                      { name: 'TimeoutError', code: 'ETIMEDOUT' }
                    );
                  }
                  const currentHopLimit =
                    typeof updatedOptions.timeout?.request === 'number' &&
                    Number.isFinite(updatedOptions.timeout.request)
                      ? updatedOptions.timeout.request
                      : remainingAfterDnsMs;
                  updatedOptions.timeout = {
                    ...updatedOptions.timeout,
                    request: Math.min(currentHopLimit, remainingAfterDnsMs),
                  };
                }
              }
            }
          } catch (error) {
            redirectValidationError = error;
            throw error;
          }
        },
      ],
    };
  }

  throwIfAborted(gotOpts.signal as AbortSignal | undefined);

  const executeGot = gotScraping as unknown as (
    options: Record<string, unknown>
  ) => GotCancelableRequest<{
    statusCode: number;
    body: unknown;
    rawBody?: Buffer;
    headers: Record<string, string | string[] | undefined>;
    url?: string;
  }>;

  const request = executeGot(gotOpts);
  let sizeLimitExceeded = false;
  let observedBytes = 0;
  let responseStatusCode: number | undefined;
  let responseHeaders: Record<string, string | string[] | undefined> | undefined;

  if (maxBytes !== undefined && typeof request.on === 'function') {
    const triggerSizeCancel = (bytes: number) => {
      if (!sizeLimitExceeded && bytes > maxBytes) {
        sizeLimitExceeded = true;
        observedBytes = bytes;
        request.cancel(`Response exceeded maximum allowed size of ${maxBytes} bytes`);
      }
    };

    request.on('request', (clientReq) => {
      responseStatusCode = undefined;
      responseHeaders = undefined;
      const onNativeResponse = (res: GotNativeResponse) => {
        responseStatusCode = res.statusCode;
        responseHeaders = res.headers;

        if (res.statusCode !== 204 && res.statusCode !== 304) {
          const rawLength = res.headers?.['content-length'] ?? res.headers?.['Content-Length'];
          const lengthVal = Array.isArray(rawLength) ? rawLength[0] : rawLength;
          if (typeof lengthVal === 'string' && /^\d+$/.test(lengthVal.trim())) {
            const declaredLength = Number.parseInt(lengthVal.trim(), 10);
            if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
              triggerSizeCancel(declaredLength);
              return;
            }
          }
        }

        if (
          res.statusCode !== undefined &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          typeof res.on === 'function'
        ) {
          let redirectHopBytes = 0;
          res.on('data', (chunk) => {
            redirectHopBytes += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk);
            triggerSizeCancel(redirectHopBytes);
          });
        }
      };
      if (typeof clientReq?.prependOnceListener === 'function') {
        clientReq.prependOnceListener('response', onNativeResponse);
      } else if (typeof clientReq?.once === 'function') {
        clientReq.once('response', onNativeResponse);
      }
    });
    request.on('response', (res) => {
      responseStatusCode = res.statusCode;
      responseHeaders = res.headers;
    });
    request.on('downloadProgress', (progress) => {
      const transferred = progress.transferred ?? 0;
      const canUseDeclaredTotal =
        responseStatusCode !== undefined &&
        responseStatusCode !== 204 &&
        responseStatusCode !== 304;
      const declaredTotal = canUseDeclaredTotal ? (progress.total ?? 0) : 0;
      triggerSizeCancel(Math.max(transferred, declaredTotal));
    });
  }

  let response: {
    statusCode: number;
    body: unknown;
    rawBody?: Buffer;
    headers: Record<string, string | string[] | undefined>;
    url?: string;
  };

  try {
    response = await request;
  } catch (error) {
    if (redirectValidationError) {
      throw redirectValidationError;
    }
    const chainedError = findLokalnieErrorInChain(error);
    if (chainedError) {
      throw chainedError;
    }
    if (sizeLimitExceeded && maxBytes !== undefined) {
      const cancelResponse = (
        error as {
          response?: {
            statusCode?: number;
            headers?: Record<string, string | string[] | undefined>;
          };
        }
      )?.response;
      const effectiveStatus = responseStatusCode ?? cancelResponse?.statusCode;
      const effectiveHeaders = responseHeaders ?? cancelResponse?.headers;
      const targetUrl = redactSensitiveText(String(gotOpts.url ?? ''), proxyUrl);
      const message = `Response from ${targetUrl} exceeded maximum allowed size (${observedBytes} > ${maxBytes} bytes)`;
      if (effectiveStatus !== undefined && TRANSIENT_STATUS_CODES.has(effectiveStatus)) {
        throw new OversizedTransientResponseError(
          message,
          effectiveStatus,
          targetUrl,
          effectiveHeaders,
          { cause: error }
        );
      }
      throw new LokalnieApiError(message, 413, targetUrl, undefined, { cause: error });
    }
    throw error;
  }

  return {
    statusCode: response.statusCode,
    body: typeof response.body === 'string' ? response.body : String(response.body ?? ''),
    ...(Buffer.isBuffer(response.rawBody) ? { rawBody: response.rawBody } : {}),
    headers: response.headers,
    ...(response.url ? { url: response.url } : {}),
  };
};

interface HostPacingState {
  queue: Promise<unknown>;
  lastRequestCompletedAt: number;
  nextAllowedAt: number;
  requestTimestamps: number[];
  queuedRequests: number;
}

interface WafDomainState {
  blockedUntil?: number;
  strikeCount: number;
  lastStatusCode?: number;
  lastMarker?: WafChallengeMarker;
  lastRetryAfterSource?: RetryAfterSource;
  lastUpstreamRetryAfter?: string;
  lastBlockedAt?: number;
}

function parseNonNegativeIntEnv(envName: string): number | undefined {
  const raw = process.env[envName]?.trim();
  if (!raw) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    logger.warn(`Ignoring invalid ${envName}; expected a non-negative integer`);
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    logger.warn(`Ignoring invalid ${envName}; expected a non-negative integer`);
    return undefined;
  }
  return Math.min(parsed, MAX_TIMER_MS);
}

function parsePositiveIntEnv(envName: string): number | undefined {
  const raw = process.env[envName]?.trim();
  if (!raw) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    logger.warn(`Ignoring invalid ${envName}; expected a positive integer`);
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    logger.warn(`Ignoring invalid ${envName}; expected a positive integer`);
    return undefined;
  }
  return Math.min(parsed, MAX_TIMER_MS);
}

/**
 * Resilient HTTP/2 client for `allegrolokalnie.pl` with Chrome TLS impersonation,
 * CookieJar integration, per-host pacing & rolling 60s window governor, SSRF protection,
 * and adaptive WAF circuit-breaker cooldown.
 */
export class LokalnieHttpClient {
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly minRequestIntervalMs: number;
  private readonly maxRequestsPerMinute: number;
  private readonly proxyUrl?: string;
  private readonly proxyResolver?: ProxyResolver;
  private sessionRefreshProvider?: SessionRefreshProvider;
  private cookieUpdateListener?: CookieUpdateListener;
  private cookieIngestGuard?: CookieIngestGuard;
  private readonly wafCooldownMs: number;
  private readonly wafCooldownStepsMs: readonly number[];
  private readonly maxResponseBytes: number;
  private readonly maxImageBytes: number;
  private readonly rejectUnauthorized: boolean;
  private readonly requester: HttpRequester;
  private readonly cookieJar: LokalnieCookieJar;
  private readonly sessionTokens = new Map<LokalnieDomain, Record<string, never>>();
  private readonly wafState = new Map<LokalnieDomain, WafDomainState>();
  private readonly hostPacing = new Map<string, HostPacingState>();
  private readonly activeSleepTimers = new Set<{
    timer: ReturnType<typeof setTimeout>;
    reject: (error: Error) => void;
  }>();
  private destroyGeneration = 0;

  public readonly maxSockets: number;
  public readonly maxFreeSockets: number;
  public readonly keepAlive: boolean;
  public readonly httpAgent?: http.Agent;
  public readonly httpsAgent?: https.Agent;

  constructor(config: LokalnieHttpClientConfig = {}) {
    const rawEnvTimeout = parsePositiveIntEnv('LOKALNIE_HTTP_TIMEOUT_MS');
    let clampedEnvTimeout: number | undefined;
    if (rawEnvTimeout !== undefined) {
      if (rawEnvTimeout < MIN_HTTP_TIMEOUT_MS || rawEnvTimeout > MAX_HTTP_TIMEOUT_MS) {
        clampedEnvTimeout = Math.min(
          Math.max(rawEnvTimeout, MIN_HTTP_TIMEOUT_MS),
          MAX_HTTP_TIMEOUT_MS
        );
        logger.warn(
          `LOKALNIE_HTTP_TIMEOUT_MS=${rawEnvTimeout} is outside [${MIN_HTTP_TIMEOUT_MS}, ${MAX_HTTP_TIMEOUT_MS}]; clamping to ${clampedEnvTimeout}ms`
        );
      } else {
        clampedEnvTimeout = rawEnvTimeout;
      }
    }
    const envMinIntervalMs = parseNonNegativeIntEnv('LOKALNIE_MIN_REQUEST_INTERVAL_MS');
    const envMaxRpm = parseNonNegativeIntEnv('LOKALNIE_MAX_REQUESTS_PER_MINUTE');
    const envWafCooldownMs = parsePositiveIntEnv('LOKALNIE_WAF_COOLDOWN_MS');

    this.timeoutMs = config.timeoutMs ?? clampedEnvTimeout ?? 15_000;
    this.maxRetries = config.maxRetries ?? 2;
    this.baseRetryDelayMs = config.baseRetryDelayMs ?? 300;
    this.minRequestIntervalMs =
      config.minRequestIntervalMs !== undefined && Number.isFinite(config.minRequestIntervalMs)
        ? Math.min(Math.max(0, Math.floor(config.minRequestIntervalMs)), MAX_TIMER_MS)
        : (envMinIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS);

    if (
      config.maxRequestsPerMinute !== undefined &&
      Number.isFinite(config.maxRequestsPerMinute)
    ) {
      this.maxRequestsPerMinute = Math.max(0, Math.floor(config.maxRequestsPerMinute));
    } else if (envMaxRpm !== undefined) {
      this.maxRequestsPerMinute = envMaxRpm;
    } else {
      this.maxRequestsPerMinute =
        this.minRequestIntervalMs <= 0 ? 0 : DEFAULT_MAX_REQUESTS_PER_MINUTE;
    }

    const rawProxyUrl = (config.proxyUrl ?? process.env.LOKALNIE_PROXY_URL)?.trim();
    this.proxyUrl = rawProxyUrl ? rawProxyUrl : undefined;
    this.proxyResolver = config.proxyResolver;
    this.sessionRefreshProvider = config.sessionRefreshProvider;
    this.cookieUpdateListener = config.cookieUpdateListener;
    this.cookieIngestGuard = config.cookieIngestGuard;
    this.wafCooldownMs =
      config.wafCooldownMs !== undefined &&
      Number.isFinite(config.wafCooldownMs) &&
      config.wafCooldownMs > 0
        ? Math.min(Math.floor(config.wafCooldownMs), MAX_TIMER_MS)
        : (envWafCooldownMs ?? DEFAULT_WAF_COOLDOWN_MS);

    const normalizedSteps = config.wafCooldownStepsMs
      ?.filter((step) => Number.isFinite(step) && step > 0)
      .map((step) => Math.min(Math.floor(step), MAX_TIMER_MS));
    this.wafCooldownStepsMs =
      normalizedSteps && normalizedSteps.length > 0
        ? normalizedSteps
        : DEFAULT_WAF_COOLDOWN_STEPS_MS;

    this.maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxImageBytes = config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    this.rejectUnauthorized = config.rejectUnauthorized ?? true;
    this.cookieJar = config.cookieJar ?? new LokalnieCookieJar();

    if (!Number.isFinite(this.maxResponseBytes) || this.maxResponseBytes <= 0) {
      throw new LokalnieError(
        'maxResponseBytes must be a positive finite number.',
        'INVALID_PARAMETERS'
      );
    }
    if (!Number.isFinite(this.maxImageBytes) || this.maxImageBytes <= 0) {
      throw new LokalnieError('maxImageBytes must be a positive finite number.', 'INVALID_PARAMETERS');
    }

    this.requester = config.requester ?? defaultGotScrapingRequester;
    this.maxSockets = config.maxSockets ?? DEFAULT_MAX_SOCKETS;
    this.maxFreeSockets = config.maxFreeSockets ?? DEFAULT_MAX_FREE_SOCKETS;
    this.keepAlive = config.keepAlive ?? true;

    if (!this.proxyUrl && !this.proxyResolver) {
      this.httpAgent = new http.Agent({
        keepAlive: this.keepAlive,
        maxSockets: this.maxSockets,
        maxFreeSockets: this.maxFreeSockets,
        timeout: 60_000,
      });

      this.httpsAgent = new https.Agent({
        keepAlive: this.keepAlive,
        maxSockets: this.maxSockets,
        maxFreeSockets: this.maxFreeSockets,
        timeout: 60_000,
      });
    }
  }

  private getSessionToken(domain: LokalnieDomain): Record<string, never> {
    let token = this.sessionTokens.get(domain);
    if (!token) {
      token = {};
      this.sessionTokens.set(domain, token);
    }
    return token;
  }

  public getCookieJar(): LokalnieCookieJar {
    return this.cookieJar;
  }

  public getSessionRefreshProvider(): SessionRefreshProvider | undefined {
    return this.sessionRefreshProvider;
  }

  /**
   * Registers or replaces the session refresh provider hook.
   */
  public setSessionRefreshProvider(provider?: SessionRefreshProvider): void {
    this.sessionRefreshProvider = provider;
  }

  /**
   * Registers or clears a listener invoked when response `Set-Cookie` headers update cookies.
   */
  public setCookieUpdateListener(listener?: CookieUpdateListener): void {
    this.cookieUpdateListener = listener;
  }

  /**
   * Registers or clears a pre-validation guard evaluated before ingesting response `Set-Cookie` headers.
   */
  public setCookieIngestGuard(guard?: CookieIngestGuard): void {
    this.cookieIngestGuard = guard;
  }

  public getProxyUrl(): string | undefined {
    return this.proxyUrl;
  }

  public getMaskedProxyUrl(): string | undefined {
    return this.proxyUrl ? maskProxyUrl(this.proxyUrl) : undefined;
  }

  public getWafStatus(domain: LokalnieDomain = DEFAULT_DOMAIN): WafStatus {
    const state = this.wafState.get(domain);
    if (!state) {
      return { domain, blocked: false };
    }

    const now = Date.now();
    const isBlocked = state.blockedUntil !== undefined && state.blockedUntil > now;
    if (!isBlocked && state.blockedUntil !== undefined) {
      state.blockedUntil = undefined;
    }

    return {
      domain,
      blocked: isBlocked,
      ...(isBlocked && state.blockedUntil !== undefined
        ? {
            blockedUntil: new Date(state.blockedUntil).toISOString(),
            retryAfterMs: state.blockedUntil - now,
          }
        : {}),
      ...(state.strikeCount > 0 ? { strikeCount: state.strikeCount } : {}),
      ...(state.lastStatusCode !== undefined ? { lastStatusCode: state.lastStatusCode } : {}),
      ...(state.lastMarker !== undefined ? { lastMarker: state.lastMarker } : {}),
      ...(state.lastRetryAfterSource !== undefined
        ? { lastRetryAfterSource: state.lastRetryAfterSource }
        : {}),
      ...(state.lastUpstreamRetryAfter !== undefined
        ? { lastUpstreamRetryAfter: state.lastUpstreamRetryAfter }
        : {}),
      ...(state.lastBlockedAt !== undefined
        ? { lastBlockedAt: new Date(state.lastBlockedAt).toISOString() }
        : {}),
    };
  }

  public getRateLimitStatus(domain: LokalnieDomain = DEFAULT_DOMAIN): RateLimitStatus {
    const state = this.hostPacing.get(domain);
    if (state) {
      this.pruneRequestTimestamps(state, Date.now());
    }
    return {
      domain,
      minRequestIntervalMs: this.minRequestIntervalMs,
      maxRequestsPerMinute: this.maxRequestsPerMinute,
      recentRequestsInWindow: state ? state.requestTimestamps.length : 0,
      queuedRequests: state ? state.queuedRequests : 0,
    };
  }

  public clearWafCooldown(domain?: LokalnieDomain): void {
    if (domain) {
      this.wafState.delete(domain);
    } else {
      this.wafState.clear();
    }
  }

  public destroy(): void {
    this.destroyGeneration += 1;
    for (const entry of this.activeSleepTimers) {
      clearTimeout(entry.timer);
      entry.reject(new LokalnieError('HTTP client has been destroyed', 'LOKALNIE_HTTP_DESTROYED'));
    }
    this.activeSleepTimers.clear();
    this.hostPacing.clear();
    this.httpAgent?.destroy();
    this.httpsAgent?.destroy();
    this.sessionTokens.clear();
  }

  public close(): void {
    this.destroy();
  }

  private assertNotDestroyed(expectedDestroyGen: number): void {
    if (this.destroyGeneration !== expectedDestroyGen) {
      throw new LokalnieError('HTTP client has been destroyed', 'LOKALNIE_HTTP_DESTROYED');
    }
  }

  private isHostOnDomain(host: string, domain: LokalnieDomain): boolean {
    return host === domain || host.endsWith(`.${domain}`);
  }

  private resolvePacingHost(rawUrl: string, fallbackDomain: LokalnieDomain): string {
    try {
      const parsed = new URL(rawUrl);
      const normalized = normalizeBareHostname(parsed.hostname);
      if (normalized) {
        return normalized;
      }
    } catch {
      // Fall back to domain when URL cannot be parsed
    }
    return fallbackDomain;
  }

  private getHostPacingState(host: string): HostPacingState {
    const existing = this.hostPacing.get(host);
    if (existing) {
      this.hostPacing.delete(host);
      this.hostPacing.set(host, existing);
      return existing;
    }

    if (this.hostPacing.size >= MAX_HOST_PACING_ENTRIES) {
      const now = Date.now();
      for (const [candidateHost, entry] of this.hostPacing.entries()) {
        if (entry.queuedRequests !== 0) {
          continue;
        }
        this.pruneRequestTimestamps(entry, now);
        if (
          entry.requestTimestamps.length === 0 &&
          entry.nextAllowedAt <= now &&
          now - entry.lastRequestCompletedAt >= HOST_PACING_IDLE_TTL_MS
        ) {
          this.hostPacing.delete(candidateHost);
        }
      }
    }

    if (this.hostPacing.size >= MAX_HOST_PACING_ENTRIES) {
      for (const [candidateHost, entry] of this.hostPacing.entries()) {
        if (entry.queuedRequests === 0) {
          this.hostPacing.delete(candidateHost);
          if (this.hostPacing.size < MAX_HOST_PACING_ENTRIES) {
            break;
          }
        }
      }
    }

    const state: HostPacingState = {
      queue: Promise.resolve(),
      lastRequestCompletedAt: 0,
      nextAllowedAt: 0,
      requestTimestamps: [],
      queuedRequests: 0,
    };
    this.hostPacing.set(host, state);
    return state;
  }

  private pruneRequestTimestamps(state: HostPacingState, nowMs: number): void {
    const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
    while (state.requestTimestamps.length > 0 && state.requestTimestamps[0]! <= cutoff) {
      state.requestTimestamps.shift();
    }
  }

  private sanitizeRetryAfterRaw(
    retryAfterHeader?: string | string[] | undefined
  ): string | undefined {
    const raw = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
    if (typeof raw !== 'string') {
      return undefined;
    }
    const stripped = raw
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ' ')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ');
    const sanitized = redactSensitiveText(stripped, this.proxyUrl)
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!sanitized) {
      return undefined;
    }
    return sanitized.length <= MAX_UPSTREAM_RETRY_AFTER_LENGTH
      ? sanitized
      : sanitized.slice(0, MAX_UPSTREAM_RETRY_AFTER_LENGTH);
  }

  private parseRetryAfterHeader(
    retryAfterHeader: string | string[] | undefined,
    nowMs: number,
    minMs: number,
    maxMs: number
  ): { rawValue?: string; delayMs?: number } {
    const raw = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
    if (typeof raw !== 'string' || !raw.trim()) {
      return {};
    }

    const trimmed = raw.trim();
    const rawValue = this.sanitizeRetryAfterRaw(trimmed);

    if (/^\d+$/.test(trimmed)) {
      const seconds = Number.parseInt(trimmed, 10);
      if (seconds > 0) {
        const rawMs = seconds * 1000;
        const clampedMs = Number.isFinite(rawMs)
          ? Math.min(Math.max(rawMs, minMs), maxMs)
          : maxMs;
        return { rawValue, delayMs: clampedMs };
      }
      return { rawValue };
    }

    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      const deltaMs = parsedDate - nowMs;
      if (deltaMs > 0) {
        return { rawValue, delayMs: Math.min(Math.max(deltaMs, minMs), maxMs) };
      }
    }

    return { rawValue };
  }

  private advanceHostPacingFloor(
    host: string,
    retryAfterHeader?: string | string[] | undefined
  ): void {
    const now = Date.now();
    const parsed = this.parseRetryAfterHeader(retryAfterHeader, now, 0, MAX_WAF_RETRY_AFTER_MS);
    if (parsed.delayMs !== undefined && parsed.delayMs > 0) {
      const state = this.getHostPacingState(host);
      state.nextAllowedAt = Math.max(state.nextAllowedAt, now + parsed.delayMs);
    }
  }

  private assertWafNotBlocked(domain: LokalnieDomain, rawUrl: string): void {
    const waf = this.getWafStatus(domain);
    if (!waf.blocked) {
      return;
    }
    const safeUrl = redactSensitiveText(rawUrl, this.proxyUrl);
    const meta: LokalnieWafErrorDetails = {
      source: 'circuit_breaker',
      ...(waf.lastMarker !== undefined ? { marker: waf.lastMarker } : {}),
      ...(waf.lastRetryAfterSource !== undefined
        ? { retryAfterSource: waf.lastRetryAfterSource }
        : {}),
      ...(waf.lastUpstreamRetryAfter !== undefined
        ? { upstreamRetryAfter: waf.lastUpstreamRetryAfter }
        : {}),
      ...(waf.strikeCount !== undefined ? { strikeCount: waf.strikeCount } : {}),
    };
    throw new LokalnieWafError(
      safeUrl,
      429,
      'WAF circuit breaker cooldown active',
      waf.retryAfterMs,
      meta
    );
  }

  private tripWafBreaker(params: {
    domain: LokalnieDomain;
    url: string;
    statusCode: number;
    reason: string;
    marker: WafChallengeMarker;
    retryAfterHeader?: string | string[] | undefined;
    usedSessionCookies: boolean;
  }): LokalnieWafError {
    const now = Date.now();
    const existing = this.wafState.get(params.domain);
    const strikeCount = (existing?.strikeCount ?? 0) + 1;

    const stepIndex = Math.min(strikeCount - 1, this.wafCooldownStepsMs.length - 1);
    const rawStepMs = this.wafCooldownStepsMs[stepIndex] ?? this.wafCooldownMs;
    const ladderMs = Math.min(rawStepMs, this.wafCooldownMs);

    const parsedHeader = this.parseRetryAfterHeader(
      params.retryAfterHeader,
      now,
      MIN_WAF_RETRY_AFTER_MS,
      MAX_WAF_RETRY_AFTER_MS
    );

    let cooldownMs: number;
    let retryAfterSource: RetryAfterSource;
    if (parsedHeader.delayMs !== undefined) {
      if (strikeCount === 1) {
        cooldownMs = parsedHeader.delayMs;
        retryAfterSource = 'header';
      } else if (parsedHeader.delayMs >= ladderMs) {
        cooldownMs = parsedHeader.delayMs;
        retryAfterSource = 'header';
      } else {
        cooldownMs = ladderMs;
        retryAfterSource = 'fallback';
      }
    } else {
      cooldownMs = ladderMs;
      retryAfterSource = 'fallback';
    }

    this.wafState.set(params.domain, {
      blockedUntil: now + cooldownMs,
      strikeCount,
      lastStatusCode: params.statusCode,
      lastMarker: params.marker,
      lastRetryAfterSource: retryAfterSource,
      ...(parsedHeader.rawValue !== undefined
        ? { lastUpstreamRetryAfter: parsedHeader.rawValue }
        : {}),
      lastBlockedAt: now,
    });

    const meta: LokalnieWafErrorDetails = {
      source: 'upstream',
      marker: params.marker,
      retryAfterSource,
      ...(parsedHeader.rawValue !== undefined
        ? { upstreamRetryAfter: parsedHeader.rawValue }
        : {}),
      usedSessionCookies: params.usedSessionCookies,
      strikeCount,
    };

    return new LokalnieWafError(params.url, params.statusCode, params.reason, cooldownMs, meta);
  }

  private async runWithPacing<T>(
    host: string,
    domain: LokalnieDomain,
    url: string,
    bypassWafCheck: boolean,
    expectedDestroyGen: number,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
    operation: () => Promise<T>
  ): Promise<T> {
    const state = this.getHostPacingState(host);
    const needsSerialization = this.minRequestIntervalMs > 0 || this.maxRequestsPerMinute > 0;
    const validTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : this.timeoutMs;
    const maxPacingWaitMs = Math.min(validTimeoutMs, MAX_PACING_WAIT_MS);

    if (!needsSerialization) {
      state.queuedRequests += 1;
      try {
        while (true) {
          this.assertNotDestroyed(expectedDestroyGen);
          throwIfAborted(signal);
          if (!bypassWafCheck) {
            this.assertWafNotBlocked(domain, url);
          }
          const now = Date.now();
          const floorWaitMs = bypassWafCheck ? 0 : state.nextAllowedAt - now;
          if (!bypassWafCheck && floorWaitMs > maxPacingWaitMs) {
            throw new LokalnieApiError(
              `Host ${host} is rate-limited (Retry-After wait ${floorWaitMs}ms exceeds ${maxPacingWaitMs}ms cap)`,
              429,
              redactSensitiveText(url, this.proxyUrl)
            );
          }
          if (floorWaitMs <= 0) {
            break;
          }
          await this.sleep(floorWaitMs, expectedDestroyGen, signal);
        }
        this.assertNotDestroyed(expectedDestroyGen);
        throwIfAborted(signal);
        if (!bypassWafCheck) {
          this.assertWafNotBlocked(domain, url);
        }
        const execNow = Date.now();
        this.pruneRequestTimestamps(state, execNow);
        state.requestTimestamps.push(execNow);
        return await operation();
      } finally {
        state.queuedRequests = Math.max(0, state.queuedRequests - 1);
      }
    }

    state.queuedRequests += 1;

    const run = async (): Promise<T> => {
      try {
        this.assertNotDestroyed(expectedDestroyGen);
        throwIfAborted(signal);
        const jitterMs =
          this.minRequestIntervalMs > 0
            ? Math.floor(Math.random() * (DEFAULT_PACING_JITTER_MS + 1))
            : 0;
        const initialNow = Date.now();
        const needsIntervalWait =
          this.minRequestIntervalMs > 0 &&
          state.lastRequestCompletedAt > 0 &&
          initialNow - state.lastRequestCompletedAt < this.minRequestIntervalMs;
        const minNextByIntervalAt = needsIntervalWait
          ? state.lastRequestCompletedAt + this.minRequestIntervalMs + jitterMs
          : 0;

        while (true) {
          this.assertNotDestroyed(expectedDestroyGen);
          throwIfAborted(signal);
          if (!bypassWafCheck) {
            this.assertWafNotBlocked(domain, url);
          }

          const now = Date.now();
          let waitMs = 0;

          if (minNextByIntervalAt > now) {
            waitMs = Math.max(waitMs, minNextByIntervalAt - now);
          }

          if (!bypassWafCheck && state.nextAllowedAt > now) {
            const floorWaitMs = state.nextAllowedAt - now;
            if (floorWaitMs > maxPacingWaitMs) {
              throw new LokalnieApiError(
                `Host ${host} is rate-limited (Retry-After wait ${floorWaitMs}ms exceeds ${maxPacingWaitMs}ms cap)`,
                429,
                redactSensitiveText(url, this.proxyUrl)
              );
            }
            waitMs = Math.max(waitMs, floorWaitMs);
          }

          if (this.maxRequestsPerMinute > 0) {
            this.pruneRequestTimestamps(state, now);
            if (state.requestTimestamps.length >= this.maxRequestsPerMinute) {
              const oldest = state.requestTimestamps[0]!;
              const windowWaitMs = oldest + RATE_LIMIT_WINDOW_MS - now;
              if (windowWaitMs > 0) {
                waitMs = Math.max(waitMs, windowWaitMs);
              }
            }
          }

          if (waitMs <= 0) {
            break;
          }

          await this.sleep(waitMs, expectedDestroyGen, signal);
        }

        // Re-check destroy, abort, and WAF inside the pacing queue immediately before invoking the upstream requester
        this.assertNotDestroyed(expectedDestroyGen);
        throwIfAborted(signal);
        if (!bypassWafCheck) {
          this.assertWafNotBlocked(domain, url);
        }

        const execNow = Date.now();
        this.pruneRequestTimestamps(state, execNow);
        state.requestTimestamps.push(execNow);

        try {
          return await operation();
        } finally {
          state.lastRequestCompletedAt = Date.now();
        }
      } finally {
        state.queuedRequests = Math.max(0, state.queuedRequests - 1);
      }
    };

    const next = state.queue.then(run, run);
    state.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async resolveActiveProxyUrl(
    domain: LokalnieDomain,
    attempt: number
  ): Promise<string | undefined> {
    if (this.proxyResolver) {
      const resolved = await this.proxyResolver.resolveProxyUrl({ domain, attempt });
      if (resolved && resolved.trim()) {
        return resolved.trim();
      }
    }
    return this.proxyUrl;
  }

  /**
   * Executes an HTTP request with per-host serialized pacing, rolling 60s window governor,
   * CookieJar attachment, adaptive WAF circuit breaker, SSRF/size limits, and idempotent
   * `GET`-only transient retries.
   */
  public async requestText(options: HttpRequestOptions): Promise<RawHttpResponse> {
    return this.executeTextRequest(options, false);
  }

  private async executeTextRequest(
    options: HttpRequestOptions,
    expectJson: boolean
  ): Promise<RawHttpResponse> {
    const domain = options.domain ?? DEFAULT_DOMAIN;
    const domainConfig = getDomainConfig(domain);
    const method = options.method ?? 'GET';
    const normalizedMethod = method.toUpperCase();
    // Strict idempotency guard: mutations (POST/PUT/DELETE) never auto-retry even if caller passes maxRetries
    const maxRetries = normalizedMethod === 'GET' ? (options.maxRetries ?? this.maxRetries) : 0;
    const startDestroyGen = this.destroyGeneration;

    this.assertNotDestroyed(startDestroyGen);
    throwIfAborted(options.signal);

    if (!options.bypassWafCheck) {
      this.assertWafNotBlocked(domain, options.url);
    }

    const cleanSearchParams: Record<string, string | number | boolean> = {};
    if (options.searchParams) {
      for (const [key, value] of Object.entries(options.searchParams)) {
        if (value !== undefined && value !== '') {
          cleanSearchParams[key] = value;
        }
      }
    }

    const isExternalFetch = Boolean(options.enforcePublicIp || options.skipCookies);
    const baseHeaders: Record<string, string> = {
      ...options.headers,
    };

    if (expectJson && !hasHeader(baseHeaders, 'accept')) {
      baseHeaders.Accept = 'application/json, text/plain, */*';
    }
    if (!hasHeader(baseHeaders, 'accept-language')) {
      baseHeaders['Accept-Language'] = domainConfig.acceptLanguage;
    }
    if (!isExternalFetch && !hasHeader(baseHeaders, 'referer')) {
      baseHeaders.Referer = `${domainConfig.baseUrl}/`;
    }
    if (
      normalizedMethod !== 'GET' &&
      normalizedMethod !== 'HEAD' &&
      !isExternalFetch &&
      !hasHeader(baseHeaders, 'origin')
    ) {
      baseHeaders.Origin = domainConfig.baseUrl;
    }

    if (!options.skipCookies) {
      const pinnedUa = this.cookieJar.getUserAgent(domain);
      if (pinnedUa && !hasHeader(baseHeaders, 'user-agent')) {
        baseHeaders['User-Agent'] = pinnedUa;
      }
    }

    let bodyPayload: string | undefined;
    if (options.json !== undefined) {
      if (!hasHeader(baseHeaders, 'content-type')) {
        baseHeaders['Content-Type'] = 'application/json';
      }
      bodyPayload = JSON.stringify(options.json);
    } else if (options.form !== undefined) {
      if (!hasHeader(baseHeaders, 'content-type')) {
        baseHeaders['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      }
      bodyPayload = new URLSearchParams(options.form).toString();
    }

    const maxBytes = options.maxBytes ?? this.maxResponseBytes;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new LokalnieError('maxBytes must be a positive finite number.', 'INVALID_PARAMETERS');
    }

    const safeUrl = redactSensitiveText(options.url, this.proxyUrl);
    const initialHost = this.resolvePacingHost(options.url, domain);
    let attempt = 0;

    while (true) {
      try {
        this.assertNotDestroyed(startDestroyGen);
        throwIfAborted(options.signal);

        const activeProxyUrl = await this.resolveActiveProxyUrl(domain, attempt);
        const cookieHeader =
          options.skipCookies || !this.isHostOnDomain(initialHost, domain)
            ? undefined
            : await this.cookieJar.getCookieHeader(domain);

        const requestHeaders: Record<string, string> = {
          ...baseHeaders,
          ...(cookieHeader && !hasHeader(baseHeaders, 'cookie') ? { Cookie: cookieHeader } : {}),
        };

        const response = await this.executeWithManualRedirects(
          {
            ...options,
            url: options.url,
            method,
            headers: requestHeaders,
            searchParams: Object.keys(cleanSearchParams).length > 0 ? cleanSearchParams : undefined,
            bodyPayload,
            domain,
            maxBytes,
            activeProxyUrl,
            expectJson,
            startDestroyGen,
          },
          attempt
        );

        if (TRANSIENT_STATUS_CODES.has(response.statusCode) && attempt < maxRetries) {
          attempt++;
          const retryAfterHeader =
            response.headers['retry-after'] ?? response.headers['Retry-After'];
          const delayMs = this.calculateBackoffDelay(attempt, retryAfterHeader);
          logger.warn(
            `Transient status ${response.statusCode} on ${safeUrl}, retrying (${attempt}/${maxRetries}) after ${delayMs}ms`
          );
          await this.sleep(delayMs, startDestroyGen, options.signal);
          continue;
        }

        this.enforceResponseSizeLimit(response, maxBytes, safeUrl);
        const finalHost = this.resolvePacingHost(response.url ?? options.url, domain);
        if (!options.skipCookies && this.isHostOnDomain(finalHost, domain)) {
          const rawSetCookie =
            response.headers['set-cookie'] ?? response.headers['Set-Cookie'];
          await this.ingestResponseCookies(domain, rawSetCookie, {
            statusCode: response.statusCode,
            body: response.body,
          });
        }
        this.inspectForErrors(response, safeUrl, options.allowRedirectResponse === true);

        if (response.statusCode >= 200 && response.statusCode < 300) {
          if (this.isHostOnDomain(finalHost, domain)) {
            this.wafState.delete(domain);
          }
        }

        return response;
      } catch (error) {
        throwIfAborted(options.signal);

        if (error instanceof OversizedTransientResponseError) {
          const retryAfterHeader =
            error.headers?.['retry-after'] ?? error.headers?.['Retry-After'];
          if (error.statusCode === 429) {
            const pacingHost = this.resolvePacingHost(options.url, domain);
            this.advanceHostPacingFloor(pacingHost, retryAfterHeader);
          }
          if (attempt < maxRetries) {
            attempt++;
            const delayMs = this.calculateBackoffDelay(attempt, retryAfterHeader);
            logger.warn(
              `Transient status ${error.statusCode} on ${safeUrl}, retrying (${attempt}/${maxRetries}) after ${delayMs}ms`
            );
            await this.sleep(delayMs, startDestroyGen, options.signal);
            continue;
          }
          throw new LokalnieApiError(error.message, error.statusCode, error.url, undefined, {
            cause: error,
          });
        }

        if (error instanceof LokalnieError) {
          throw error;
        }

        const rawMessage = error instanceof Error ? error.message : String(error);
        const safeMessage = redactSensitiveText(rawMessage, this.proxyUrl);

        if (isTransientNetworkError(error) && attempt < maxRetries) {
          attempt++;
          const delayMs = this.calculateBackoffDelay(attempt);
          logger.warn(
            `Transient network error on ${safeUrl}, retrying (${attempt}/${maxRetries}) after ${delayMs}ms: ${safeMessage}`
          );
          await this.sleep(delayMs, startDestroyGen, options.signal);
          continue;
        }

        if (isTransientNetworkError(error)) {
          throw new LokalnieApiError(
            `Network request failed for ${safeUrl}: ${safeMessage}`,
            0,
            safeUrl,
            undefined,
            { cause: error }
          );
        }

        if (error instanceof Error && safeMessage !== error.message) {
          const sanitizedError = new Error(safeMessage, { cause: error });
          sanitizedError.name = error.name;
          const errWithCode = error as NodeJS.ErrnoException;
          if (errWithCode.code !== undefined) {
            (sanitizedError as NodeJS.ErrnoException).code = errWithCode.code;
          }
          throw sanitizedError;
        }

        throw error;
      }
    }
  }

  private async executeWithManualRedirects(
    params: {
      url: string;
      method: 'GET' | 'POST' | 'PUT' | 'DELETE';
      headers: Record<string, string>;
      searchParams?: Record<string, string | number | boolean>;
      bodyPayload?: string;
      domain: LokalnieDomain;
      timeoutMs?: number;
      followRedirect?: boolean;
      manualRedirects?: boolean;
      allowRedirectResponse?: boolean;
      maxBytes: number;
      validateRedirectUrl?: (url: string) => void;
      enforcePublicIp?: boolean;
      skipCookies?: boolean;
      bypassWafCheck?: boolean;
      skipWafBreakerTrip?: boolean;
      signal?: AbortSignal;
      activeProxyUrl?: string;
      expectJson?: boolean;
      startDestroyGen: number;
    },
    attempt: number
  ): Promise<RawHttpResponse> {
    const useManualRedirects = params.manualRedirects ?? params.validateRedirectUrl !== undefined;
    let currentUrl = params.url;
    let currentSearchParams = params.searchParams;

    for (let hop = 0; hop <= MAX_MANUAL_REDIRECTS; hop++) {
      this.assertNotDestroyed(params.startDestroyGen);
      throwIfAborted(params.signal);

      const effectiveTimeoutMs = params.timeoutMs ?? this.timeoutMs;
      const requestConfig: Record<string, unknown> = {
        url: currentUrl,
        method: params.method,
        headers: params.headers,
        http2: true,
        https: {
          rejectUnauthorized: this.rejectUnauthorized,
        },
        throwHttpErrors: false,
        sessionToken: this.getSessionToken(params.domain),
        maxBytes: params.maxBytes,
        timeout: {
          request: effectiveTimeoutMs,
        },
        headerGeneratorOptions: {
          browsers: [{ name: 'chrome', minVersion: 128 }],
          devices: ['desktop'],
          operatingSystems: ['windows', 'linux'],
        },
      };

      if (currentSearchParams) {
        requestConfig.searchParams = currentSearchParams;
      }
      if (params.bodyPayload !== undefined) {
        requestConfig.body = params.bodyPayload;
      }
      if (useManualRedirects) {
        requestConfig.followRedirect = false;
      } else if (params.followRedirect !== undefined) {
        requestConfig.followRedirect = params.followRedirect;
      }
      if (params.validateRedirectUrl) {
        requestConfig.validateRedirectUrl = params.validateRedirectUrl;
      }
      if (params.enforcePublicIp) {
        requestConfig.enforcePublicIp = true;
      }
      if (params.signal) {
        requestConfig.signal = params.signal;
      }
      if (params.activeProxyUrl) {
        requestConfig.proxyUrl = params.activeProxyUrl;
      } else if (this.httpAgent && this.httpsAgent) {
        requestConfig.agent = {
          http: this.httpAgent,
          https: this.httpsAgent,
        };
      }

      const pacingHost = this.resolvePacingHost(currentUrl, params.domain);
      const safeHopUrl = redactSensitiveText(currentUrl, params.activeProxyUrl);
      logger.debug(`HTTP ${params.method} ${safeHopUrl} (attempt ${attempt + 1}, hop ${hop})`);

      const usedSessionCookies = Object.entries(params.headers).some(
        ([key, value]) => key.toLowerCase() === 'cookie' && value.trim().length > 0
      );

      const response = await this.runWithPacing(
        pacingHost,
        params.domain,
        currentUrl,
        params.bypassWafCheck === true,
        params.startDestroyGen,
        params.signal,
        effectiveTimeoutMs,
        async () => {
          this.assertNotDestroyed(params.startDestroyGen);
          throwIfAborted(params.signal);
          const raw = await this.requester(requestConfig);

          // Check WAF challenge BEFORE ingesting Set-Cookie or releasing the per-host pacing queue
          const wafChallenge = detectWafChallenge(raw.statusCode, raw.body);
          if (wafChallenge) {
            if (params.skipWafBreakerTrip) {
              throw new LokalnieWafError(safeHopUrl, raw.statusCode, wafChallenge.reason, undefined, {
                source: 'upstream',
                marker: wafChallenge.marker,
                usedSessionCookies,
              });
            }
            const retryAfterHeader = raw.headers['retry-after'] ?? raw.headers['Retry-After'];
            throw this.tripWafBreaker({
              domain: params.domain,
              url: safeHopUrl,
              statusCode: raw.statusCode,
              reason: wafChallenge.reason,
              marker: wafChallenge.marker,
              retryAfterHeader,
              usedSessionCookies,
            });
          }

          if (
            params.expectJson &&
            raw.statusCode >= 200 &&
            raw.statusCode < 300 &&
            /^(<!doctype html|<html|<head>)/i.test(raw.body.trim())
          ) {
            if (params.skipWafBreakerTrip) {
              throw new LokalnieWafError(
                safeHopUrl,
                raw.statusCode,
                'Expected JSON response but received HTML challenge page',
                undefined,
                {
                  source: 'upstream',
                  marker: 'html_on_json_endpoint',
                  usedSessionCookies,
                }
              );
            }
            const retryAfterHeader = raw.headers['retry-after'] ?? raw.headers['Retry-After'];
            throw this.tripWafBreaker({
              domain: params.domain,
              url: safeHopUrl,
              statusCode: raw.statusCode,
              reason: 'Expected JSON response but received HTML challenge page',
              marker: 'html_on_json_endpoint',
              retryAfterHeader,
              usedSessionCookies,
            });
          }

          if (raw.statusCode === 429) {
            const retryAfterHeader = raw.headers['retry-after'] ?? raw.headers['Retry-After'];
            this.advanceHostPacingFloor(pacingHost, retryAfterHeader);
          }

          return raw;
        }
      );

      const effectiveResponseUrl = response.url ?? currentUrl;
      const isRedirect = response.statusCode >= 300 && response.statusCode < 400;
      if (!isRedirect || !useManualRedirects || params.allowRedirectResponse === true) {
        return { ...response, url: effectiveResponseUrl };
      }

      if (hop >= MAX_MANUAL_REDIRECTS) {
        throw new LokalnieError(
          `Exceeded maximum redirect limit (${MAX_MANUAL_REDIRECTS}) starting from ${redactSensitiveText(params.url, params.activeProxyUrl)}`,
          'INVALID_LISTING_URL'
        );
      }

      const rawLoc = response.headers.location ?? response.headers.Location;
      const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
      if (!location || !location.trim()) {
        return { ...response, url: effectiveResponseUrl };
      }

      const nextUrl = new URL(location, currentUrl).toString();
      if (params.validateRedirectUrl) {
        params.validateRedirectUrl(nextUrl);
      }
      if (params.enforcePublicIp) {
        assertPublicHostnameAndLiteralIp(parseDestinationUrl(nextUrl));
      }

      const prevOrigin = new URL(currentUrl).origin;
      const nextOrigin = new URL(nextUrl).origin;
      const isCrossOrigin = nextOrigin !== prevOrigin;
      const hopHost = this.resolvePacingHost(effectiveResponseUrl, params.domain);

      if (!params.skipCookies && this.isHostOnDomain(hopHost, params.domain)) {
        const rawSetCookie =
          response.headers['set-cookie'] ?? response.headers['Set-Cookie'];
        await this.ingestResponseCookies(params.domain, rawSetCookie, {
          statusCode: response.statusCode,
        });
      }

      const nextHost = this.resolvePacingHost(nextUrl, params.domain);
      const nextHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(params.headers)) {
        const lower = k.toLowerCase();
        if (isCrossOrigin && SENSITIVE_CROSS_ORIGIN_HEADERS.has(lower)) {
          continue;
        }
        if (!isCrossOrigin && lower === 'cookie' && !params.skipCookies) {
          continue;
        }
        nextHeaders[k] = v;
      }

      if (!isCrossOrigin && !params.skipCookies && this.isHostOnDomain(nextHost, params.domain)) {
        const refreshedCookies = await this.cookieJar.getCookieHeader(params.domain);
        if (refreshedCookies) {
          nextHeaders.Cookie = refreshedCookies;
        }
      }
      params.headers = nextHeaders;

      currentUrl = nextUrl;
      currentSearchParams = undefined;
    }

    throw new LokalnieError(
      `Exceeded maximum redirect limit (${MAX_MANUAL_REDIRECTS})`,
      'INVALID_LISTING_URL'
    );
  }

  /**
   * Executes an HTTP request and parses the response payload as JSON (`T`).
   */
  public async requestJson<T>(options: HttpRequestOptions): Promise<T> {
    const response = await this.executeTextRequest(options, true);
    const trimmed = response.body.trim();
    const safeUrl = redactSensitiveText(options.url, this.proxyUrl);

    if (response.statusCode >= 300 && response.statusCode < 400) {
      throw new LokalnieApiError(
        `Unexpected HTTP ${response.statusCode} redirect from ${safeUrl}`,
        response.statusCode,
        safeUrl,
        redactSensitiveText(trimmed.slice(0, 500), this.proxyUrl)
      );
    }

    if (!trimmed) {
      return {} as T;
    }

    try {
      return JSON.parse(trimmed) as T;
    } catch (error) {
      throw new LokalnieApiError(
        `Failed to parse JSON from ${safeUrl}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        response.statusCode,
        safeUrl,
        redactSensitiveText(trimmed.slice(0, 500), this.proxyUrl),
        { cause: error }
      );
    }
  }

  /**
   * Downloads an image over SSRF-hardened HTTPS (5 MiB cap) and returns base64 + MIME type.
   */
  public async fetchImageAsBase64(
    url: string,
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<FetchedImageResult> {
    const validatedUrl = validateImageUrl(url);
    const normalizedUrl = validatedUrl.toString();

    const response = await this.requestText({
      url: normalizedUrl,
      method: 'GET',
      domain,
      maxBytes: this.maxImageBytes,
      followRedirect: false,
      validateRedirectUrl: validateImageUrl,
      enforcePublicIp: true,
      skipCookies: true,
      skipWafBreakerTrip: true,
      headers: {
        Accept: 'image/jpeg,image/png,image/webp,image/*;q=0.9,*/*;q=0.8',
      },
    });

    const buffer =
      response.rawBody !== undefined
        ? Buffer.isBuffer(response.rawBody)
          ? response.rawBody
          : Buffer.from(response.rawBody)
        : Buffer.isBuffer(response.body)
          ? response.body
          : Buffer.from(response.body);

    if (buffer.byteLength > this.maxImageBytes) {
      throw new LokalnieApiError(
        `Image payload from ${normalizedUrl} (${buffer.byteLength} bytes) exceeds maximum allowed limit of ${this.maxImageBytes} bytes`,
        response.statusCode || 413,
        normalizedUrl
      );
    }

    if (buffer.byteLength === 0) {
      throw new LokalnieApiError(
        `Received empty image payload (0 bytes) from ${normalizedUrl}`,
        response.statusCode,
        normalizedUrl
      );
    }

    const rawContentType = response.headers['content-type'] ?? response.headers['Content-Type'];
    const headerValue = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
    const parsedMime = headerValue?.split(';')[0]?.trim().toLowerCase();

    if (
      parsedMime &&
      !parsedMime.startsWith('image/') &&
      parsedMime !== 'application/octet-stream' &&
      parsedMime !== 'binary/octet-stream'
    ) {
      throw new LokalnieApiError(
        `Expected image content-type from ${normalizedUrl} but received "${parsedMime}"`,
        response.statusCode,
        normalizedUrl,
        response.body.slice(0, 300)
      );
    }

    if (/^\s*(<!doctype html|<html|<head>)/i.test(response.body)) {
      throw new LokalnieApiError(
        `Expected binary image from ${normalizedUrl} but received HTML document`,
        response.statusCode,
        normalizedUrl,
        response.body.slice(0, 300)
      );
    }

    let mimeType = 'image/jpeg';
    if (parsedMime && parsedMime.startsWith('image/')) {
      mimeType = parsedMime;
    } else if (/\.png(?:[?;#]|$)/i.test(normalizedUrl)) {
      mimeType = 'image/png';
    } else if (/\.webp(?:[?;#]|$)/i.test(normalizedUrl)) {
      mimeType = 'image/webp';
    } else if (/\.gif(?:[?;#]|$)/i.test(normalizedUrl)) {
      mimeType = 'image/gif';
    }

    return {
      url: normalizedUrl,
      base64: buffer.toString('base64'),
      mimeType,
      byteLength: buffer.byteLength,
    };
  }

  private async ingestResponseCookies(
    domain: LokalnieDomain,
    rawSetCookie: string | string[] | undefined,
    meta?: CookieUpdateMeta
  ): Promise<void> {
    let blockedCookieNames: ReadonlySet<string> | undefined;
    let preventDeletionCookieNames: ReadonlySet<string> | undefined;
    if (this.cookieIngestGuard && meta) {
      const decision = await this.cookieIngestGuard(domain, meta);
      const allow = typeof decision === 'boolean' ? decision : decision.allow;
      if (!allow) {
        return;
      }
      if (typeof decision !== 'boolean') {
        blockedCookieNames = decision.blockedCookieNames;
        preventDeletionCookieNames = decision.preventDeletionCookieNames;
      }
    }

    const ingestOptions =
      blockedCookieNames || preventDeletionCookieNames
        ? {
            ...(blockedCookieNames ? { blockedCookieNames } : {}),
            ...(preventDeletionCookieNames ? { preventDeletionCookieNames } : {}),
          }
        : undefined;
    const changedNames = await this.cookieJar.ingestSetCookieHeaders(
      domain,
      rawSetCookie,
      ingestOptions
    );
    const hasDataConfigBody =
      typeof meta?.body === 'string' && meta.body.toLowerCase().includes('data-config');
    if (
      !this.cookieUpdateListener ||
      !meta ||
      meta.statusCode < 200 ||
      meta.statusCode >= 300 ||
      (changedNames.length === 0 && !hasDataConfigBody)
    ) {
      return;
    }

    try {
      const snapshot = await this.cookieJar.getCookiesSnapshot(domain);
      await this.cookieUpdateListener(domain, snapshot, Array.from(new Set(changedNames)), meta);
    } catch (error) {
      const safeMessage = redactSensitiveText(
        error instanceof Error ? error.message : String(error),
        this.proxyUrl
      );
      logger.warn(`Cookie update listener failed for ${domain}: ${safeMessage}`);
    }
  }

  private enforceResponseSizeLimit(
    response: RawHttpResponse,
    maxBytes: number,
    safeUrl: string
  ): void {
    if (response.statusCode !== 204 && response.statusCode !== 304) {
      const rawContentLength =
        response.headers['content-length'] ?? response.headers['Content-Length'];
      const headerVal = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
      if (typeof headerVal === 'string' && /^\d+$/.test(headerVal.trim())) {
        const declaredLength = Number.parseInt(headerVal.trim(), 10);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          throw new LokalnieApiError(
            `Response Content-Length from ${safeUrl} (${declaredLength} bytes) exceeds maximum allowed limit of ${maxBytes} bytes`,
            response.statusCode || 413,
            safeUrl
          );
        }
      }
    }

    const bodyByteLength =
      response.rawBody !== undefined
        ? response.rawBody.byteLength
        : Buffer.byteLength(response.body ?? '', 'utf8');

    if (bodyByteLength > maxBytes) {
      throw new LokalnieApiError(
        `Response payload from ${safeUrl} (${bodyByteLength} bytes) exceeds maximum allowed limit of ${maxBytes} bytes`,
        response.statusCode || 413,
        safeUrl
      );
    }
  }

  private inspectForErrors(
    response: RawHttpResponse,
    url: string,
    allowRedirectResponse: boolean
  ): void {
    const { statusCode, body } = response;
    if (statusCode >= 300 && statusCode < 400) {
      if (allowRedirectResponse) {
        return;
      }
      throw new LokalnieApiError(
        `Unexpected HTTP ${statusCode} redirect from ${url}`,
        statusCode,
        url,
        redactSensitiveText(body.slice(0, 1000), this.proxyUrl)
      );
    }
    if (statusCode >= 400) {
      let detailMessage = `HTTP ${statusCode} from ${url}`;
      try {
        const parsed = JSON.parse(body) as {
          error?: { title?: string; detail?: string } | string;
          message?: string;
          errors?: Array<{ message?: string }>;
        };
        if (typeof parsed.error === 'string') {
          detailMessage += `: ${parsed.error}`;
        } else if (parsed.error?.detail || parsed.error?.title) {
          detailMessage += `: ${parsed.error.title ?? ''} ${parsed.error.detail ?? ''}`.trim();
        } else if (parsed.message) {
          detailMessage += `: ${parsed.message}`;
        } else if (Array.isArray(parsed.errors) && parsed.errors[0]?.message) {
          detailMessage += `: ${parsed.errors[0].message}`;
        }
      } catch {
        // Non-JSON error body
      }
      throw new LokalnieApiError(
        detailMessage,
        statusCode,
        url,
        redactSensitiveText(body.slice(0, 1000), this.proxyUrl)
      );
    }
  }

  public calculateBackoffDelay(
    attempt: number,
    retryAfterHeader?: string | string[] | undefined
  ): number {
    if (retryAfterHeader !== undefined) {
      const rawHeader = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
      if (typeof rawHeader === 'string' && rawHeader.trim()) {
        const trimmed = rawHeader.trim();
        if (/^\d+$/.test(trimmed)) {
          const seconds = Number.parseInt(trimmed, 10);
          return Math.min(seconds * 1000, 10_000);
        }
        const parsedDate = Date.parse(trimmed);
        if (!Number.isNaN(parsedDate)) {
          const delayFromDate = parsedDate - Date.now();
          if (delayFromDate > 0) {
            return Math.min(delayFromDate, 10_000);
          }
        }
      }
    }

    if (this.baseRetryDelayMs <= 0) {
      return 0;
    }

    const exponentialDelay = this.baseRetryDelayMs * 2 ** (attempt - 1);
    const jitter = Math.floor(Math.random() * Math.min(exponentialDelay * 0.5 + 100, 450));
    return Math.min(exponentialDelay + jitter, 10_000);
  }

  private async sleep(
    delayMs: number,
    expectedDestroyGen?: number,
    signal?: AbortSignal
  ): Promise<void> {
    if (expectedDestroyGen !== undefined) {
      this.assertNotDestroyed(expectedDestroyGen);
    }
    throwIfAborted(signal);
    if (delayMs <= 0) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const entry: {
        timer: ReturnType<typeof setTimeout>;
        reject: (error: Error) => void;
      } = {
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        reject: (error: Error) => {
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
          reject(error);
        },
      };
      onAbort = () => {
        clearTimeout(entry.timer);
        this.activeSleepTimers.delete(entry);
        reject(createAbortError(signal));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      entry.timer = setTimeout(() => {
        this.activeSleepTimers.delete(entry);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      }, delayMs);
      this.activeSleepTimers.add(entry);
    });
  }
}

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
import { redactSensitiveText } from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import { LokalnieCookieJar } from './cookie-jar.js';
import { LokalnieApiError, LokalnieError, LokalnieWafError } from './errors.js';

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_WAF_COOLDOWN_MS = 5 * 60_000;
export const DEFAULT_MAX_SOCKETS = 2;
export const DEFAULT_MAX_FREE_SOCKETS = 2;
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 400;
export const MAX_MANUAL_REDIRECTS = 3;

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
  /** When true (and followRedirect === false), returns 3xx responses instead of following or throwing. */
  allowRedirectResponse?: boolean;
  maxBytes?: number;
  validateRedirectUrl?: (url: string) => void;
  enforcePublicIp?: boolean;
  /** Skip attaching/ingesting CookieJar cookies for isolated public CDN requests. */
  skipCookies?: boolean;
  /** Bypass pre-request WAF cooldown check (e.g., explicit `--probe-network` diagnostics). */
  bypassWafCheck?: boolean;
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
  maxSockets?: number;
  maxFreeSockets?: number;
  keepAlive?: boolean;
  proxyUrl?: string;
  proxyResolver?: ProxyResolver;
  sessionRefreshProvider?: SessionRefreshProvider;
  cookieUpdateListener?: CookieUpdateListener;
  wafCooldownMs?: number;
  maxResponseBytes?: number;
  maxImageBytes?: number;
  cookieJar?: LokalnieCookieJar;
  requester?: HttpRequester;
}

export interface WafStatus {
  readonly domain: LokalnieDomain;
  readonly blocked: boolean;
  readonly blockedUntil?: string;
  readonly retryAfterMs?: number;
}

/**
 * Detects Allegro WAF / DataDome / captcha interstitial responses (`403` HTML/captcha,
 * `429` captcha, or `HTTP 200` `allegrocaptcha` / DataDome interstitials).
 */
export function isWafChallengeResponse(statusCode: number, body: string): string | undefined {
  const lower = body.toLowerCase();
  const hasCaptchaMarker =
    lower.includes('allegrocaptcha') ||
    lower.includes('captcha-delivery') ||
    lower.includes('datadome') ||
    (lower.includes('dd=') && lower.includes('geo.captcha'));

  if (hasCaptchaMarker) {
    return `WAF/CAPTCHA marker detected on HTTP ${statusCode}`;
  }

  if (
    statusCode === 403 &&
    /<!doctype html|<html|<head>|<title>access denied<\/title>|reference-number/i.test(body)
  ) {
    return 'HTML challenge on HTTP 403';
  }

  return undefined;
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

/**
 * Resilient HTTP/2 client for `allegrolokalnie.pl` with Chrome TLS impersonation,
 * CookieJar integration, pacing queue, SSRF protection, and WAF circuit-breaker cooldown.
 */
export class LokalnieHttpClient {
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly minRequestIntervalMs: number;
  private readonly proxyUrl?: string;
  private readonly proxyResolver?: ProxyResolver;
  private sessionRefreshProvider?: SessionRefreshProvider;
  private cookieUpdateListener?: CookieUpdateListener;
  private readonly wafCooldownMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxImageBytes: number;
  private readonly requester: HttpRequester;
  private readonly cookieJar: LokalnieCookieJar;
  private readonly sessionTokens = new Map<LokalnieDomain, Record<string, never>>();
  private readonly wafBlockedUntil = new Map<LokalnieDomain, number>();

  private pacingQueue: Promise<unknown> = Promise.resolve();
  private lastRequestCompletedAt = 0;

  public readonly maxSockets: number;
  public readonly maxFreeSockets: number;
  public readonly keepAlive: boolean;
  public readonly httpAgent?: http.Agent;
  public readonly httpsAgent?: https.Agent;

  constructor(config: LokalnieHttpClientConfig = {}) {
    const rawEnvTimeout = process.env.LOKALNIE_HTTP_TIMEOUT_MS?.trim();
    const envTimeout =
      rawEnvTimeout && /^\d+$/.test(rawEnvTimeout) ? Number.parseInt(rawEnvTimeout, 10) : undefined;

    this.timeoutMs = config.timeoutMs ?? envTimeout ?? 15_000;
    this.maxRetries = config.maxRetries ?? 2;
    this.baseRetryDelayMs = config.baseRetryDelayMs ?? 300;
    this.minRequestIntervalMs = config.minRequestIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS;
    const rawProxyUrl = (config.proxyUrl ?? process.env.LOKALNIE_PROXY_URL)?.trim();
    this.proxyUrl = rawProxyUrl ? rawProxyUrl : undefined;
    this.proxyResolver = config.proxyResolver;
    this.sessionRefreshProvider = config.sessionRefreshProvider;
    this.cookieUpdateListener = config.cookieUpdateListener;
    this.wafCooldownMs = config.wafCooldownMs ?? DEFAULT_WAF_COOLDOWN_MS;
    this.maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxImageBytes = config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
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

  public getProxyUrl(): string | undefined {
    return this.proxyUrl;
  }

  public getMaskedProxyUrl(): string | undefined {
    return this.proxyUrl ? redactSensitiveText(this.proxyUrl, this.proxyUrl) : undefined;
  }

  public getWafStatus(domain: LokalnieDomain = DEFAULT_DOMAIN): WafStatus {
    const blockedUntil = this.wafBlockedUntil.get(domain);
    if (blockedUntil !== undefined && blockedUntil > Date.now()) {
      return {
        domain,
        blocked: true,
        blockedUntil: new Date(blockedUntil).toISOString(),
        retryAfterMs: blockedUntil - Date.now(),
      };
    }
    if (blockedUntil !== undefined) {
      this.wafBlockedUntil.delete(domain);
    }
    return { domain, blocked: false };
  }

  public clearWafCooldown(domain?: LokalnieDomain): void {
    if (domain) {
      this.wafBlockedUntil.delete(domain);
    } else {
      this.wafBlockedUntil.clear();
    }
  }

  public destroy(): void {
    this.httpAgent?.destroy();
    this.httpsAgent?.destroy();
    this.sessionTokens.clear();
  }

  public close(): void {
    this.destroy();
  }

  private async runWithPacing<T>(operation: () => Promise<T>): Promise<T> {
    if (this.minRequestIntervalMs <= 0) {
      return operation();
    }

    const run = async (): Promise<T> => {
      const elapsed = Date.now() - this.lastRequestCompletedAt;
      if (this.lastRequestCompletedAt > 0 && elapsed < this.minRequestIntervalMs) {
        const jitter = Math.floor(Math.random() * 120);
        await this.sleep(this.minRequestIntervalMs - elapsed + jitter);
      }
      try {
        return await operation();
      } finally {
        this.lastRequestCompletedAt = Date.now();
      }
    };

    const next = this.pacingQueue.then(run, run);
    this.pacingQueue = next.then(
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
   * Executes an HTTP request with serialized pacing, CookieJar attachment, WAF circuit breaker,
   * SSRF/size limits, and idempotent `GET`-only transient retries.
   */
  public async requestText(options: HttpRequestOptions): Promise<RawHttpResponse> {
    const domain = options.domain ?? DEFAULT_DOMAIN;
    const domainConfig = getDomainConfig(domain);
    const method = options.method ?? 'GET';
    const normalizedMethod = method.toUpperCase();
    // Strict idempotency guard: mutations (POST/PUT/DELETE) never auto-retry even if caller passes maxRetries
    const maxRetries = normalizedMethod === 'GET' ? (options.maxRetries ?? this.maxRetries) : 0;

    if (!options.bypassWafCheck) {
      const waf = this.getWafStatus(domain);
      if (waf.blocked) {
        const safeUrl = redactSensitiveText(options.url, this.proxyUrl);
        throw new LokalnieWafError(
          safeUrl,
          429,
          'WAF circuit breaker cooldown active',
          waf.retryAfterMs
        );
      }
    }

    const cleanSearchParams: Record<string, string | number | boolean> = {};
    if (options.searchParams) {
      for (const [key, value] of Object.entries(options.searchParams)) {
        if (value !== undefined && value !== '') {
          cleanSearchParams[key] = value;
        }
      }
    }

    const baseHeaders: Record<string, string> = {
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': domainConfig.acceptLanguage,
      Referer: `${domainConfig.baseUrl}/`,
      Origin: domainConfig.baseUrl,
      ...options.headers,
    };

    if (!options.skipCookies) {
      const pinnedUa = this.cookieJar.getUserAgent(domain);
      if (pinnedUa && !Object.keys(baseHeaders).some((k) => k.toLowerCase() === 'user-agent')) {
        baseHeaders['User-Agent'] = pinnedUa;
      }
    }

    let bodyPayload: string | undefined;
    if (options.json !== undefined) {
      baseHeaders['Content-Type'] = baseHeaders['Content-Type'] ?? 'application/json';
      bodyPayload = JSON.stringify(options.json);
    } else if (options.form !== undefined) {
      baseHeaders['Content-Type'] =
        baseHeaders['Content-Type'] ?? 'application/x-www-form-urlencoded;charset=UTF-8';
      bodyPayload = new URLSearchParams(options.form).toString();
    }

    const maxBytes = options.maxBytes ?? this.maxResponseBytes;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new LokalnieError('maxBytes must be a positive finite number.', 'INVALID_PARAMETERS');
    }

    const safeUrl = redactSensitiveText(options.url, this.proxyUrl);
    let attempt = 0;

    while (true) {
      try {
        const activeProxyUrl = await this.resolveActiveProxyUrl(domain, attempt);
        const cookieHeader = options.skipCookies
          ? undefined
          : await this.cookieJar.getCookieHeader(domain);

        const requestHeaders: Record<string, string> = {
          ...baseHeaders,
          ...(cookieHeader && !Object.keys(baseHeaders).some((k) => k.toLowerCase() === 'cookie')
            ? { Cookie: cookieHeader }
            : {}),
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
          },
          attempt
        );

        // Check WAF challenge BEFORE ingesting Set-Cookie so captcha cookies never poison the jar
        const wafReason = isWafChallengeResponse(response.statusCode, response.body);
        if (wafReason) {
          this.wafBlockedUntil.set(domain, Date.now() + this.wafCooldownMs);
          throw new LokalnieWafError(safeUrl, response.statusCode, wafReason, this.wafCooldownMs);
        }

        if (TRANSIENT_STATUS_CODES.has(response.statusCode) && attempt < maxRetries) {
          attempt++;
          const retryAfterHeader =
            response.headers['retry-after'] ?? response.headers['Retry-After'];
          const delayMs = this.calculateBackoffDelay(attempt, retryAfterHeader);
          logger.warn(
            `Transient status ${response.statusCode} on ${safeUrl}, retrying (${attempt}/${maxRetries}) after ${delayMs}ms`
          );
          await this.sleep(delayMs);
          continue;
        }

        this.enforceResponseSizeLimit(response, maxBytes, safeUrl);
        if (!options.skipCookies) {
          const rawSetCookie =
            response.headers['set-cookie'] ?? response.headers['Set-Cookie'];
          await this.ingestResponseCookies(domain, rawSetCookie, {
            statusCode: response.statusCode,
            body: response.body,
          });
        }
        this.inspectForErrors(response, safeUrl, options.allowRedirectResponse === true);
        return response;
      } catch (error) {
        if (error instanceof OversizedTransientResponseError) {
          if (attempt < maxRetries) {
            attempt++;
            const retryAfterHeader =
              error.headers?.['retry-after'] ?? error.headers?.['Retry-After'];
            const delayMs = this.calculateBackoffDelay(attempt, retryAfterHeader);
            logger.warn(
              `Transient status ${error.statusCode} on ${safeUrl}, retrying (${attempt}/${maxRetries}) after ${delayMs}ms`
            );
            await this.sleep(delayMs);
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
          await this.sleep(delayMs);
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
      allowRedirectResponse?: boolean;
      maxBytes: number;
      validateRedirectUrl?: (url: string) => void;
      enforcePublicIp?: boolean;
      skipCookies?: boolean;
      activeProxyUrl?: string;
    },
    attempt: number
  ): Promise<RawHttpResponse> {
    let currentUrl = params.url;
    let currentSearchParams = params.searchParams;

    for (let hop = 0; hop <= MAX_MANUAL_REDIRECTS; hop++) {
      const requestConfig: Record<string, unknown> = {
        url: currentUrl,
        method: params.method,
        headers: params.headers,
        http2: true,
        throwHttpErrors: false,
        sessionToken: this.getSessionToken(params.domain),
        maxBytes: params.maxBytes,
        timeout: {
          request: params.timeoutMs ?? this.timeoutMs,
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
      if (params.followRedirect !== undefined) {
        requestConfig.followRedirect = params.followRedirect;
      }
      if (params.validateRedirectUrl) {
        requestConfig.validateRedirectUrl = params.validateRedirectUrl;
      }
      if (params.enforcePublicIp) {
        requestConfig.enforcePublicIp = true;
      }
      if (params.activeProxyUrl) {
        requestConfig.proxyUrl = params.activeProxyUrl;
      } else if (this.httpAgent && this.httpsAgent) {
        requestConfig.agent = {
          http: this.httpAgent,
          https: this.httpsAgent,
        };
      }

      const safeHopUrl = redactSensitiveText(currentUrl, params.activeProxyUrl);
      logger.debug(`HTTP ${params.method} ${safeHopUrl} (attempt ${attempt + 1}, hop ${hop})`);

      const response = await this.runWithPacing(() => this.requester(requestConfig));

      const isRedirect = response.statusCode >= 300 && response.statusCode < 400;
      if (
        !isRedirect ||
        params.followRedirect !== false ||
        params.allowRedirectResponse === true
      ) {
        return { ...response, url: response.url ?? currentUrl };
      }

      const wafReason = isWafChallengeResponse(response.statusCode, response.body);
      if (wafReason) {
        return response;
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
        return response;
      }

      const nextUrl = new URL(location, currentUrl).toString();
      if (params.validateRedirectUrl) {
        params.validateRedirectUrl(nextUrl);
      }
      if (params.enforcePublicIp) {
        assertPublicHostnameAndLiteralIp(parseDestinationUrl(nextUrl));
      }

      if (!params.skipCookies) {
        const rawSetCookie =
          response.headers['set-cookie'] ?? response.headers['Set-Cookie'];
        await this.ingestResponseCookies(params.domain, rawSetCookie, {
          statusCode: response.statusCode,
        });
        const refreshedCookies = await this.cookieJar.getCookieHeader(params.domain);
        const nextHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(params.headers)) {
          if (k.toLowerCase() !== 'cookie') {
            nextHeaders[k] = v;
          }
        }
        if (refreshedCookies) {
          nextHeaders.Cookie = refreshedCookies;
        }
        params.headers = nextHeaders;
      }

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
    const response = await this.requestText(options);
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

    if (/^(<!doctype html|<html|<head>)/i.test(trimmed)) {
      const domain = options.domain ?? DEFAULT_DOMAIN;
      this.wafBlockedUntil.set(domain, Date.now() + this.wafCooldownMs);
      throw new LokalnieWafError(
        safeUrl,
        response.statusCode,
        'Expected JSON response but received HTML challenge page',
        this.wafCooldownMs
      );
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
    const changedNames = await this.cookieJar.ingestSetCookieHeaders(domain, rawSetCookie);
    if (
      !this.cookieUpdateListener ||
      changedNames.length === 0 ||
      !meta ||
      meta.statusCode < 200 ||
      meta.statusCode >= 300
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
    if (allowRedirectResponse && statusCode >= 300 && statusCode < 400) {
      return;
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

  private async sleep(delayMs: number): Promise<void> {
    if (delayMs <= 0) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }
}

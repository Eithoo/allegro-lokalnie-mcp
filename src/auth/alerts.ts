/**
 * @fileoverview SSRF-safe, rate-limited webhook alert notifier for session lifecycle events
 * (`expiry_warning`, `session_revoked`, `refresh_failed`, `refresh_recovered`).
 */

import dns from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, isIPv4, isIPv6, type LookupFunction } from 'node:net';
import type { LokalnieDomain } from '../config/domains.js';
import { LokalnieError } from '../http/errors.js';
import { logger } from '../utils/logger.js';
import { redactSensitiveText } from '../utils/redact.js';

export type SessionAlertEvent =
  | 'expiry_warning'
  | 'session_revoked'
  | 'refresh_failed'
  | 'refresh_recovered';

export interface SessionAlertPayload {
  service: 'allegro-lokalnie-mcp';
  event: SessionAlertEvent;
  domain: LokalnieDomain;
  message: string;
  expiresAt?: string;
  remainingHours?: number;
  timestamp: string;
}

export interface SessionAlertNotifierOptions {
  webhookUrl?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  fetcher?: typeof fetch;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export const DEFAULT_ALERT_MIN_INTERVAL_MS = 6 * 60 * 60_000;
export const DEFAULT_ALERT_TIMEOUT_MS = 5_000;
export const MAX_ALERT_TIMEOUT_MS = 2_147_483_647;

interface AlertResponseLike {
  ok: boolean;
  status: number;
  type?: string;
  body?: { cancel?: () => Promise<unknown> } | null;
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

function isDisallowedAlertIpv4(hostname: string): boolean {
  const octets = hostname.split('.').map(Number);
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    return true;
  }
  const [a, b] = octets as [number, number, number, number];
  // Block unspecified (0.0.0.0/8) and link-local / cloud metadata (169.254.0.0/16)
  return a === 0 || (a === 169 && b === 254);
}

function isDisallowedAlertIpv6(hostname: string): boolean {
  const hextets = parseIpv6Hextets(hostname);
  if (!hextets) {
    return true;
  }

  const allZero = hextets.every((h) => h === 0);
  if (allZero) {
    return true;
  }

  // Block AWS IPv6 metadata endpoint fd00:ec2::254
  const isAwsIpv6Metadata =
    hextets[0] === 0xfd00 &&
    hextets[1] === 0x0ec2 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 0x0254;
  if (isAwsIpv6Metadata) {
    return true;
  }

  // Block IPv6 link-local fe80::/10
  if ((hextets[0]! & 0xffc0) === 0xfe80) {
    return true;
  }

  // Block NAT64 64:ff9b::/96 (RFC 6052 well-known prefix that can embed IPv4 metadata/unspecified ranges)
  if (
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0
  ) {
    return true;
  }

  // Block IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96 except ::1) targeting 0.0.0.0/8 or 169.254.0.0/16
  const leadingZeroPrefix =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0;
  const isLoopback = leadingZeroPrefix && hextets[5] === 0 && hextets[6] === 0 && hextets[7] === 1;
  if (leadingZeroPrefix && !isLoopback && (hextets[5] === 0xffff || hextets[5] === 0)) {
    const firstOctet = (hextets[6]! >> 8) & 0xff;
    const secondOctet = hextets[6]! & 0xff;
    return firstOctet === 0 || (firstOctet === 169 && secondOctet === 254);
  }

  return false;
}

function normalizeBareHostname(rawHostname: string): string {
  const lower = rawHostname.trim().toLowerCase();
  const unwrapped = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  return unwrapped.replace(/\.+$/, '');
}

function isLoopbackHost(normalizedHost: string): boolean {
  return normalizedHost === 'localhost' || normalizedHost === '127.0.0.1' || normalizedHost === '::1';
}

function assertSafeResolvedAlertIp(rawAddress: unknown, host: string): void {
  if (typeof rawAddress !== 'string' || !rawAddress) {
    throw new LokalnieError(
      `Invalid resolved IP address "${String(rawAddress ?? '')}" for alert webhook host "${host}".`,
      'INVALID_PARAMETERS'
    );
  }
  const ip = normalizeBareHostname(rawAddress);
  if (isIPv4(ip)) {
    if (isDisallowedAlertIpv4(ip)) {
      throw new LokalnieError(
        `Disallowed resolved IPv4 address "${ip}" for alert webhook host "${host}".`,
        'INVALID_PARAMETERS'
      );
    }
  } else if (isIPv6(ip) || ip.includes(':')) {
    if (isDisallowedAlertIpv6(ip)) {
      throw new LokalnieError(
        `Disallowed resolved IPv6 address "${ip}" for alert webhook host "${host}".`,
        'INVALID_PARAMETERS'
      );
    }
  } else {
    throw new LokalnieError(
      `Invalid resolved IP address "${ip}" for alert webhook host "${host}".`,
      'INVALID_PARAMETERS'
    );
  }
}

/**
 * Creates a socket-level DNS `lookup` hook for alert webhook requests that validates every resolved
 * IP address at TCP connect time so DNS rebinding (TOCTOU) cannot target metadata or link-local ranges.
 */
export function createAlertSafeDnsLookup(
  customAsyncLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
  timeoutMs: number = DEFAULT_ALERT_TIMEOUT_MS
): LookupFunction {
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.max(1, Math.min(Math.floor(timeoutMs), MAX_ALERT_TIMEOUT_MS))
      : DEFAULT_ALERT_TIMEOUT_MS;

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
    const options: dns.LookupOptions =
      typeof optionsOrCallback === 'function'
        ? {}
        : typeof optionsOrCallback === 'number'
          ? { family: optionsOrCallback }
          : optionsOrCallback;

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      callback(err, address, family);
    };

    const normalizedHost = normalizeBareHostname(hostname);
    timer = setTimeout(() => {
      finish(
        Object.assign(
          new Error(`DNS lookup timed out after ${effectiveTimeoutMs}ms for "${normalizedHost}"`),
          { name: 'TimeoutError', code: 'ETIMEDOUT' }
        ) as NodeJS.ErrnoException,
        options.all ? [] : ''
      );
    }, effectiveTimeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    const inspectAndFinish = (entries: Array<{ address: string; family: number }>): void => {
      if (!Array.isArray(entries) || entries.length === 0) {
        finish(
          new LokalnieError(
            `Alert webhook host "${normalizedHost}" did not resolve to any IP address.`,
            'INVALID_PARAMETERS'
          ) as unknown as NodeJS.ErrnoException,
          options.all ? [] : ''
        );
        return;
      }

      if (!isLoopbackHost(normalizedHost)) {
        try {
          for (const entry of entries) {
            assertSafeResolvedAlertIp(entry?.address, normalizedHost);
          }
        } catch (validationError) {
          finish(
            validationError as unknown as NodeJS.ErrnoException,
            options.all ? [] : ''
          );
          return;
        }
      }

      if (options.all) {
        finish(null, entries);
      } else {
        const first = entries[0]!;
        finish(null, first.address, first.family);
      }
    };

    if (customAsyncLookup) {
      const lookupPromise = Promise.resolve().then(() => customAsyncLookup(normalizedHost));
      lookupPromise.catch(() => undefined);
      void lookupPromise.then(
        (entries) => inspectAndFinish(entries),
        (err: unknown) => {
          const nodeErr =
            err instanceof Error ? (err as NodeJS.ErrnoException) : new Error(String(err));
          finish(nodeErr, options.all ? [] : '');
        }
      );
      return;
    }

    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        finish(err, options.all ? [] : '');
        return;
      }
      inspectAndFinish(addresses);
    });
  }) as LookupFunction;
}

/**
 * Validates an alert webhook URL:
 * - Allows `https:` for public/homelab hosts or `http:` strictly for loopback
 *   (`localhost`, `127.0.0.1`, `::1`, `[::1]`).
 * - Rejects embedded credentials, non-HTTP(S) schemes, unspecified addresses,
 *   link-local ranges (`169.254.*`, `fe80::/10`), and cloud metadata hosts.
 *
 * @throws {LokalnieError} With code `INVALID_PARAMETERS` on validation failure.
 */
export function validateAlertWebhookUrl(rawUrl: string): URL {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new LokalnieError('Alert webhook URL must be a non-empty URL.', 'INVALID_PARAMETERS');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LokalnieError('Alert webhook URL is malformed.', 'INVALID_PARAMETERS');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new LokalnieError(
      `Unsupported alert webhook protocol "${parsed.protocol}". Only HTTPS (or HTTP for loopback) is allowed.`,
      'INVALID_PARAMETERS'
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new LokalnieError(
      'Embedded credentials are not allowed in alert webhook URLs.',
      'INVALID_PARAMETERS'
    );
  }

  const normalizedHost = normalizeBareHostname(parsed.hostname);
  if (!normalizedHost) {
    throw new LokalnieError('Alert webhook URL is missing a valid hostname.', 'INVALID_PARAMETERS');
  }

  if (
    normalizedHost === 'metadata.google.internal' ||
    normalizedHost.endsWith('.metadata.google.internal') ||
    normalizedHost === 'metadata.goog'
  ) {
    throw new LokalnieError(
      `Disallowed cloud metadata host "${normalizedHost}" in alert webhook URL.`,
      'INVALID_PARAMETERS'
    );
  }

  if (isIPv4(normalizedHost)) {
    if (isDisallowedAlertIpv4(normalizedHost)) {
      throw new LokalnieError(
        `Disallowed IPv4 host "${normalizedHost}" in alert webhook URL.`,
        'INVALID_PARAMETERS'
      );
    }
  } else if (isIPv6(normalizedHost) || normalizedHost.includes(':')) {
    if (isDisallowedAlertIpv6(normalizedHost)) {
      throw new LokalnieError(
        `Disallowed IPv6 host "${normalizedHost}" in alert webhook URL.`,
        'INVALID_PARAMETERS'
      );
    }
  }

  if (parsed.protocol === 'http:' && !isLoopbackHost(normalizedHost)) {
    throw new LokalnieError(
      `Insecure HTTP alert webhook URLs are only allowed for loopback hosts (localhost, 127.0.0.1, ::1); got "${normalizedHost}".`,
      'INVALID_PARAMETERS'
    );
  }

  return parsed;
}

/**
 * Sends non-secret, rate-limited JSON webhook notifications for session health transitions.
 * Never throws on configuration or network errors so MCP startup and tool calls stay resilient.
 */
export class SessionAlertNotifier {
  private readonly validatedUrl?: URL;
  private readonly minIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly customFetcher?: typeof fetch;
  private readonly dnsLookup?: (
    hostname: string
  ) => Promise<Array<{ address: string; family: number }>>;
  private readonly lastSentAt = new Map<string, number>();
  private invalidUrlLogged = false;

  constructor(options: SessionAlertNotifierOptions = {}) {
    const rawWebhookUrl =
      (options.webhookUrl ?? process.env.LOKALNIE_ALERT_WEBHOOK_URL)?.trim() || undefined;

    this.minIntervalMs =
      options.minIntervalMs !== undefined &&
      Number.isFinite(options.minIntervalMs) &&
      options.minIntervalMs >= 0
        ? options.minIntervalMs
        : DEFAULT_ALERT_MIN_INTERVAL_MS;

    this.timeoutMs =
      options.timeoutMs !== undefined &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.max(1, Math.min(Math.floor(options.timeoutMs), MAX_ALERT_TIMEOUT_MS))
        : DEFAULT_ALERT_TIMEOUT_MS;

    this.customFetcher = options.fetcher;
    if (options.dnsLookup) {
      this.dnsLookup = options.dnsLookup;
    } else if (options.fetcher) {
      this.dnsLookup = (hostname: string) => dnsLookup(hostname, { all: true });
    }

    if (rawWebhookUrl) {
      try {
        this.validatedUrl = validateAlertWebhookUrl(rawWebhookUrl);
      } catch (error) {
        this.logInvalidWebhookOnce(rawWebhookUrl, error);
        this.validatedUrl = undefined;
      }
    }
  }

  private sanitizeAlertErrorText(rawText: string): string {
    let sanitized = rawText;
    const maskedWebhook = this.getMaskedWebhookUrl() ?? '[redacted-webhook]';

    if (this.validatedUrl) {
      const fullUrl = this.validatedUrl.toString();
      if (fullUrl && sanitized.includes(fullUrl)) {
        sanitized = sanitized.split(fullUrl).join(maskedWebhook);
      }

      const urlWithoutHash = `${this.validatedUrl.origin}${this.validatedUrl.pathname}${this.validatedUrl.search}`;
      if (urlWithoutHash && sanitized.includes(urlWithoutHash)) {
        sanitized = sanitized.split(urlWithoutHash).join(maskedWebhook);
      }

      const urlOriginAndPath = `${this.validatedUrl.origin}${this.validatedUrl.pathname}`;
      if (
        urlOriginAndPath &&
        this.validatedUrl.pathname !== '/' &&
        sanitized.includes(urlOriginAndPath)
      ) {
        sanitized = sanitized.split(urlOriginAndPath).join(maskedWebhook);
      }

      if (this.validatedUrl.search && sanitized.includes(this.validatedUrl.search)) {
        sanitized = sanitized.split(this.validatedUrl.search).join('');
      }

      if (
        this.validatedUrl.pathname &&
        this.validatedUrl.pathname.length > 1 &&
        sanitized.includes(this.validatedUrl.pathname)
      ) {
        sanitized = sanitized.split(this.validatedUrl.pathname).join('/***');
      }
    }

    return redactSensitiveText(sanitized);
  }

  private logInvalidWebhookOnce(rawUrl: string, error: unknown): void {
    if (this.invalidUrlLogged) {
      return;
    }
    this.invalidUrlLogged = true;

    let maskedTarget = '[invalid-url]';
    let rawSearch = '';
    let rawPath = '';
    try {
      const parsed = new URL(rawUrl);
      const base = `${parsed.protocol}//${parsed.host}`;
      maskedTarget = parsed.pathname && parsed.pathname !== '/' ? `${base}/***` : base;
      rawSearch = parsed.search;
      rawPath = parsed.pathname && parsed.pathname.length > 1 ? parsed.pathname : '';
    } catch {
      // Avoid logging raw unparseable strings that might contain tokens
    }

    let reasonText = error instanceof Error ? error.message : String(error);
    if (rawUrl && reasonText.includes(rawUrl)) {
      reasonText = reasonText.split(rawUrl).join(maskedTarget);
    }
    if (rawSearch && reasonText.includes(rawSearch)) {
      reasonText = reasonText.split(rawSearch).join('');
    }
    if (rawPath && reasonText.includes(rawPath)) {
      reasonText = reasonText.split(rawPath).join('/***');
    }

    logger.warn('Disabling session alert notifier due to invalid webhook URL', {
      webhook: redactSensitiveText(maskedTarget),
      reason: redactSensitiveText(reasonText),
    });
  }

  private sendPinnedAlertRequest(targetUrl: URL, bodyJson: string): Promise<AlertResponseLike> {
    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const lookup = createAlertSafeDnsLookup(this.dnsLookup, this.timeoutMs);
    const signal = AbortSignal.timeout(this.timeoutMs);

    return new Promise<AlertResponseLike>((resolve, reject) => {
      let settled = false;
      const req = transport.request(
        targetUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyJson, 'utf8'),
            'User-Agent': 'allegro-lokalnie-mcp',
          },
          lookup,
          signal,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          res.resume();
          if (!settled) {
            settled = true;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              type: 'default',
            });
          }
        }
      );

      req.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      req.end(bodyJson);
    });
  }

  private async resolveHostWithTimeout(
    host: string
  ): Promise<Array<{ address: string; family: number }>> {
    if (!this.dnsLookup) {
      return [];
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lookupPromise = this.dnsLookup(host);
    lookupPromise.catch(() => undefined);

    try {
      return await Promise.race([
        lookupPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              Object.assign(
                new Error(`DNS lookup timed out after ${this.timeoutMs}ms for "${host}"`),
                { name: 'TimeoutError', code: 'ETIMEDOUT' }
              )
            );
          }, this.timeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Returns `true` when a valid alert webhook URL is configured.
   */
  public isEnabled(): boolean {
    return this.validatedUrl !== undefined;
  }

  /**
   * Returns a capability-safe redacted representation of the configured webhook URL
   * (`origin/***` when non-root path is present, or `origin`), with pathname secrets,
   * query strings, hashes, and credentials stripped, or `undefined` if alerts are disabled.
   */
  public getMaskedWebhookUrl(): string | undefined {
    if (!this.validatedUrl) {
      return undefined;
    }
    return this.validatedUrl.pathname && this.validatedUrl.pathname !== '/'
      ? `${this.validatedUrl.origin}/***`
      : this.validatedUrl.origin;
  }

  /**
   * Dispatches a rate-limited session alert webhook (`POST` JSON).
   * Returns `true` if delivered (`2xx`), or `false` if disabled, rate-limited, or failed.
   */
  public async notify(
    event: SessionAlertEvent,
    domain: LokalnieDomain,
    details: { message: string; expiresAt?: string; remainingHours?: number }
  ): Promise<boolean> {
    if (!this.validatedUrl) {
      return false;
    }

    const now = Date.now();
    const rateLimitKey = `${domain}:${event}`;
    const lastSent = this.lastSentAt.get(rateLimitKey);
    if (lastSent !== undefined && now - lastSent < this.minIntervalMs) {
      return false;
    }

    const payload: SessionAlertPayload = {
      service: 'allegro-lokalnie-mcp',
      event,
      domain,
      message: this.sanitizeAlertErrorText(details.message),
      ...(details.expiresAt !== undefined ? { expiresAt: details.expiresAt } : {}),
      ...(details.remainingHours !== undefined && Number.isFinite(details.remainingHours)
        ? { remainingHours: details.remainingHours }
        : {}),
      timestamp: new Date(now).toISOString(),
    };

    try {
      const bodyJson = JSON.stringify(payload);
      let response: AlertResponseLike;

      if (this.customFetcher) {
        const host = normalizeBareHostname(this.validatedUrl.hostname);
        if (this.dnsLookup && !isLoopbackHost(host) && !isIP(host)) {
          const resolved = await this.resolveHostWithTimeout(host);
          if (!Array.isArray(resolved) || resolved.length === 0) {
            throw new LokalnieError(
              `Alert webhook host "${host}" did not resolve to any IP address.`,
              'INVALID_PARAMETERS'
            );
          }
          for (const entry of resolved) {
            assertSafeResolvedAlertIp(entry?.address, host);
          }
        }

        response = await this.customFetcher(this.validatedUrl.toString(), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'allegro-lokalnie-mcp',
          },
          body: bodyJson,
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } else {
        response = await this.sendPinnedAlertRequest(this.validatedUrl, bodyJson);
      }

      if (typeof response.body?.cancel === 'function') {
        await Promise.resolve(response.body.cancel()).catch(() => undefined);
      }

      if (
        (response.status >= 300 && response.status < 400) ||
        response.type === 'opaqueredirect'
      ) {
        logger.warn('Session alert webhook redirect blocked', {
          event,
          domain,
          status: response.status,
          webhook: this.getMaskedWebhookUrl(),
        });
        return false;
      }

      if (!response.ok) {
        logger.warn('Session alert webhook returned non-OK status', {
          event,
          domain,
          status: response.status,
          webhook: this.getMaskedWebhookUrl(),
        });
        return false;
      }

      this.lastSentAt.set(rateLimitKey, now);
      if (event === 'refresh_recovered') {
        this.lastSentAt.delete(`${domain}:expiry_warning`);
        this.lastSentAt.delete(`${domain}:session_revoked`);
        this.lastSentAt.delete(`${domain}:refresh_failed`);
      }
      return true;
    } catch (error) {
      logger.warn('Failed to deliver session alert webhook', {
        event,
        domain,
        webhook: this.getMaskedWebhookUrl(),
        error: this.sanitizeAlertErrorText(
          error instanceof Error ? error.message : String(error)
        ),
      });
      return false;
    }
  }
}

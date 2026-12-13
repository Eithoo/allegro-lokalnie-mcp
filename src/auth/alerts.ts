/**
 * @fileoverview SSRF-safe, rate-limited webhook alert notifier for session lifecycle events
 * (`expiry_warning`, `session_revoked`, `refresh_failed`, `refresh_recovered`).
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, isIPv4, isIPv6 } from 'node:net';
import type { LokalnieDomain } from '../config/domains.js';
import { LokalnieError } from '../http/errors.js';
import { redactSensitiveText } from '../utils/formatters.js';
import { logger } from '../utils/logger.js';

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

  // Block IPv4-mapped IPv6 addresses targeting 0.0.0.0/8 or 169.254.0.0/16
  const isIpv4Mapped =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff;
  if (isIpv4Mapped) {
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
  private readonly fetcher: typeof fetch;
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
        ? options.timeoutMs
        : DEFAULT_ALERT_TIMEOUT_MS;

    this.fetcher = options.fetcher ?? fetch;
    if (options.dnsLookup) {
      this.dnsLookup = options.dnsLookup;
    } else if (!options.fetcher) {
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

      if (this.validatedUrl.search && sanitized.includes(this.validatedUrl.search)) {
        sanitized = sanitized.split(this.validatedUrl.search).join(maskedWebhook);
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
    try {
      const parsed = new URL(rawUrl);
      maskedTarget = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
      rawSearch = parsed.search;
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

    logger.warn('Disabling session alert notifier due to invalid webhook URL', {
      webhook: redactSensitiveText(maskedTarget),
      reason: redactSensitiveText(reasonText),
    });
  }

  /**
   * Returns `true` when a valid alert webhook URL is configured.
   */
  public isEnabled(): boolean {
    return this.validatedUrl !== undefined;
  }

  /**
   * Returns `origin + pathname` of the configured webhook URL (with query and hash stripped),
   * or `undefined` if alerts are disabled.
   */
  public getMaskedWebhookUrl(): string | undefined {
    if (!this.validatedUrl) {
      return undefined;
    }
    return `${this.validatedUrl.origin}${this.validatedUrl.pathname}`;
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
      const host = normalizeBareHostname(this.validatedUrl.hostname);
      if (this.dnsLookup && !isLoopbackHost(host) && !isIP(host)) {
        const resolved = await this.dnsLookup(host);
        if (!Array.isArray(resolved) || resolved.length === 0) {
          throw new LokalnieError(
            `Alert webhook host "${host}" did not resolve to any IP address.`,
            'INVALID_PARAMETERS'
          );
        }
        for (const entry of resolved) {
          const ip = normalizeBareHostname(entry.address);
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
      }

      const response = await this.fetcher(this.validatedUrl.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'allegro-lokalnie-mcp',
        },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });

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

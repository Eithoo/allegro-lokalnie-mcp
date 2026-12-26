/**
 * @fileoverview Structured domain error hierarchy for `allegro-lokalnie-mcp`.
 *
 * Mirrors `olx-mcp-light/src/http/errors.ts` so multi-platform callers and
 * `toToolError()` handle failures uniformly across marketplaces.
 */

/**
 * Machine-readable error codes emitted across `allegro-lokalnie-mcp`.
 */
export type LokalnieErrorCode =
  | 'LOKALNIE_ERROR'
  | 'LOKALNIE_API_ERROR'
  | 'LOKALNIE_AUTH_ERROR'
  | 'LOKALNIE_WAF_BLOCKED'
  | 'INVALID_LISTING_URL'
  | 'INVALID_PARAMETERS'
  | 'LIVE_BIDDING_DISABLED'
  | 'UNKNOWN_ERROR';

const MAX_ERROR_BODY_LENGTH = 1000;
const MAX_UPSTREAM_RETRY_AFTER_LENGTH = 128;

/**
 * Specific WAF / anti-bot challenge marker detected on an upstream response.
 */
export type WafChallengeMarker =
  | 'allegrocaptcha'
  | 'captcha-delivery'
  | 'datadome'
  | 'geo-captcha'
  | 'html_403_challenge'
  | 'html_on_json_endpoint';

/**
 * Indicates whether a WAF error came from a live upstream challenge or a local circuit-breaker fast-fail.
 */
export type WafErrorSource = 'upstream' | 'circuit_breaker';

/**
 * Indicates whether a WAF cooldown duration came from an upstream `Retry-After` header or fallback ladder.
 */
export type RetryAfterSource = 'header' | 'fallback';

/**
 * Structured non-secret diagnostic metadata attached to {@link LokalnieWafError}.
 */
export interface LokalnieWafErrorDetails {
  readonly source?: WafErrorSource;
  readonly marker?: WafChallengeMarker;
  readonly retryAfterSource?: RetryAfterSource;
  readonly upstreamRetryAfter?: string;
  readonly usedSessionCookies?: boolean;
  readonly strikeCount?: number;
}

function redactErrorText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^/\s@]+)@/gi, '$1:***@')
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: ***')
    .replace(/(_ui_key=|wdctx=|_cmuid=)[^;\s"']+/gi, '$1***')
    .replace(/"(_ui_key|wdctx|_cmuid)"\s*:\s*"[^"]*"/gi, '"$1":"***"')
    .replace(/(x-csrf-token|csrf-token|_csrf_token)(["']?\s*[:=]\s*["']?)([^;\s"',}]+)/gi, '$1$2***')
    .replace(/SFMyNTY\.[A-Za-z0-9_+=/.-]+/g, 'SFMyNTY.***');
}

function sanitizeUpstreamRetryAfter(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = redactErrorText(value).replace(/[\r\n\t]+/g, ' ').trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.length <= MAX_UPSTREAM_RETRY_AFTER_LENGTH) {
    return normalized;
  }
  return normalized.slice(0, MAX_UPSTREAM_RETRY_AFTER_LENGTH);
}

function truncateResponseBody(body: string | undefined): string | undefined {
  if (body === undefined) {
    return undefined;
  }
  const redacted = redactErrorText(body);
  if (redacted.length <= MAX_ERROR_BODY_LENGTH) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_ERROR_BODY_LENGTH)}...[truncated]`;
}

/**
 * Base error class for all `allegro-lokalnie-mcp` operational errors.
 */
export class LokalnieError extends Error {
  public readonly code: LokalnieErrorCode | string;

  constructor(
    message: string,
    code: LokalnieErrorCode | string = 'LOKALNIE_ERROR',
    options?: ErrorOptions
  ) {
    super(redactErrorText(message), options);
    this.name = new.target.name;
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * Serializes the error into a structured JSON object suitable for MCP tool responses.
   */
  public toJSON(): Record<string, unknown> {
    return {
      error: true,
      name: this.name,
      code: this.code,
      message: this.message,
    };
  }
}

/**
 * Error thrown when an Allegro Lokalnie endpoint returns a non-2xx HTTP status,
 * fails network transport, or returns malformed payloads.
 */
export class LokalnieApiError extends LokalnieError {
  public readonly statusCode: number;
  public readonly url: string;
  public readonly responseBody?: string;

  constructor(
    message: string,
    statusCode: number,
    url: string,
    responseBody?: string,
    options?: ErrorOptions
  ) {
    super(message, 'LOKALNIE_API_ERROR', options);
    this.statusCode = statusCode;
    this.url = redactErrorText(url);
    this.responseBody = truncateResponseBody(responseBody);
  }

  public override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      statusCode: this.statusCode,
      url: this.url,
      ...(this.responseBody !== undefined ? { responseBody: this.responseBody } : {}),
    };
  }
}

/**
 * Error thrown during session import, CSRF verification, or authenticated requests
 * when authentication is missing, expired, or rejected. Never swallowed into fallbacks.
 */
export class LokalnieAuthError extends LokalnieError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'LOKALNIE_AUTH_ERROR', options);
  }
}

/**
 * Error thrown when Allegro WAF / DataDome intercepts a request (`403`/`429` or
 * `HTTP 200` `allegrocaptcha` challenge interstitial) or while the per-domain circuit
 * breaker cooldown is active.
 */
export class LokalnieWafError extends LokalnieError {
  public readonly url: string;
  public readonly statusCode: number;
  public readonly retryAfterMs?: number;
  public readonly source?: WafErrorSource;
  public readonly marker?: WafChallengeMarker;
  public readonly retryAfterSource?: RetryAfterSource;
  public readonly upstreamRetryAfter?: string;
  public readonly usedSessionCookies?: boolean;
  public readonly strikeCount?: number;

  constructor(
    url: string,
    statusCode: number,
    details?: string,
    retryAfterMs?: number,
    meta?: LokalnieWafErrorDetails
  ) {
    const safeUrl = redactErrorText(url);
    const safeDetails = details !== undefined ? redactErrorText(details) : undefined;
    super(
      `Request to ${safeUrl} was blocked by WAF / anti-bot protection (HTTP ${statusCode})${
        safeDetails ? `: ${safeDetails}` : ''
      }`,
      'LOKALNIE_WAF_BLOCKED'
    );
    this.url = safeUrl;
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
    this.source = meta?.source;
    this.marker = meta?.marker;
    this.retryAfterSource = meta?.retryAfterSource;
    this.upstreamRetryAfter = sanitizeUpstreamRetryAfter(meta?.upstreamRetryAfter);
    this.usedSessionCookies = meta?.usedSessionCookies;
    this.strikeCount = meta?.strikeCount;
  }

  public override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      statusCode: this.statusCode,
      url: this.url,
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.source !== undefined ? { source: this.source } : {}),
      ...(this.marker !== undefined ? { marker: this.marker } : {}),
      ...(this.retryAfterSource !== undefined ? { retryAfterSource: this.retryAfterSource } : {}),
      ...(this.upstreamRetryAfter !== undefined
        ? { upstreamRetryAfter: this.upstreamRetryAfter }
        : {}),
      ...(this.usedSessionCookies !== undefined
        ? { usedSessionCookies: this.usedSessionCookies }
        : {}),
      ...(this.strikeCount !== undefined ? { strikeCount: this.strikeCount } : {}),
    };
  }
}

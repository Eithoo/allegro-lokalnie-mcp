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

function redactErrorText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^/\s@]+)@/gi, '$1:***@')
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: ***')
    .replace(/(_ui_key=|wdctx=|_cmuid=)[^;\s"']+/gi, '$1***')
    .replace(/"(_ui_key|wdctx|_cmuid)"\s*:\s*"[^"]*"/gi, '"$1":"***"')
    .replace(/(x-csrf-token|csrf-token|_csrf_token)(["']?\s*[:=]\s*["']?)([^;\s"',}]+)/gi, '$1$2***')
    .replace(/SFMyNTY\.[A-Za-z0-9_+=/.-]+/g, 'SFMyNTY.***');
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

  constructor(url: string, statusCode: number, details?: string, retryAfterMs?: number) {
    super(
      `Request to ${url} was blocked by WAF / anti-bot protection (HTTP ${statusCode})${
        details ? `: ${details}` : ''
      }`,
      'LOKALNIE_WAF_BLOCKED'
    );
    this.url = url;
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
  }

  public override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      statusCode: this.statusCode,
      url: this.url,
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
    };
  }
}

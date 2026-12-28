/**
 * @fileoverview Thread/async-safe per-domain cookie jar for `allegro-lokalnie-mcp`.
 *
 * Manages Allegro Lokalnie session and WAF cookies (`_ui_key`, `_cmuid`, `wdctx`),
 * parses raw tokens, `Cookie` headers, and DevTools `cURL` commands, and ensures
 * sensitive cookie values are never exposed in diagnostics.
 */

import { DEFAULT_DOMAIN, type LokalnieDomain } from '../config/domains.js';
import { LokalnieError } from './errors.js';

/**
 * Parsed result from importing a raw `_ui_key`, `Cookie` header, or DevTools `cURL` command.
 */
export interface ParsedCookieImport {
  readonly cookies: Record<string, string>;
  readonly userAgent?: string;
}

const COOKIE_ATTRIBUTE_NAMES = new Set([
  'path',
  'domain',
  'expires',
  'max-age',
  'secure',
  'httponly',
  'samesite',
  'priority',
  'partitioned',
]);

function normalizeWindowsCurlEscapes(raw: string): string {
  return raw
    .replace(/\^\r?\n/g, ' ')
    .replace(/\\\r?\n/g, ' ')
    .replace(/\^([\\"'^&|<>])/g, '$1');
}

function unquoteShellArg(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function extractCurlFlagHeader(command: string, headerName: string): string | undefined {
  const escapedName = headerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sqRegex = new RegExp(`(?:-H|--header)\\s+'\\s*${escapedName}\\s*:\\s*([^']+)'`, 'i');
  const dqRegex = new RegExp(`(?:-H|--header)\\s+"\\s*${escapedName}\\s*:\\s*([^"]+)"`, 'i');
  const match = command.match(sqRegex) ?? command.match(dqRegex);
  return match?.[1]?.trim();
}

function extractCurlCookieFlag(command: string): string | undefined {
  const sqRegex = /(?:^|\s)(?:-b|--cookie)\s+'([^']+)'/i;
  const dqRegex = /(?:^|\s)(?:-b|--cookie)\s+"([^"]+)"/i;
  const match = command.match(sqRegex) ?? command.match(dqRegex);
  return match?.[1]?.trim();
}

/**
 * Parses a raw `_ui_key` token, `Cookie:` / semicolon-delimited header string,
 * or Unix/Windows DevTools `cURL` command into cookie pairs and optional `User-Agent`.
 *
 * @throws {LokalnieError} With code `INVALID_PARAMETERS` if no valid cookies can be parsed.
 */
export function parseCookieString(rawInput: string): ParsedCookieImport {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new LokalnieError('Cookie or cURL input cannot be empty.', 'INVALID_PARAMETERS');
  }

  let cookiePayload = trimmed;
  let userAgent: string | undefined;

  if (/^curl(?:\.exe)?\b/i.test(trimmed)) {
    const normalizedCurl = normalizeWindowsCurlEscapes(trimmed);
    const headerCookie = extractCurlFlagHeader(normalizedCurl, 'cookie');
    const flagCookie = extractCurlCookieFlag(normalizedCurl);
    const uaHeader = extractCurlFlagHeader(normalizedCurl, 'user-agent');
    if (uaHeader) {
      userAgent = unquoteShellArg(uaHeader);
    }

    const extracted = headerCookie ?? flagCookie;
    if (!extracted) {
      throw new LokalnieError(
        'cURL command does not contain a Cookie header (-H "cookie: ...") or -b cookie flag.',
        'INVALID_PARAMETERS'
      );
    }
    cookiePayload = extracted;
  } else {
    cookiePayload = cookiePayload.replace(/^cookie\s*:\s*/i, '').trim();
  }

  // Raw _ui_key value passed directly (e.g. "SFMyNTY....")
  if (!cookiePayload.includes('=') && !cookiePayload.includes(';') && !/\s/.test(cookiePayload)) {
    return {
      cookies: { _ui_key: cookiePayload },
      ...(userAgent ? { userAgent } : {}),
    };
  }

  const cookies: Record<string, string> = {};
  for (const part of cookiePayload.split(';')) {
    const segment = part.trim();
    if (!segment) {
      continue;
    }
    const eqIdx = segment.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const name = segment.slice(0, eqIdx).trim();
    const value = segment.slice(eqIdx + 1).trim();
    if (!name || COOKIE_ATTRIBUTE_NAMES.has(name.toLowerCase()) || !value) {
      continue;
    }
    cookies[name] = value;
  }

  if (Object.keys(cookies).length === 0) {
    throw new LokalnieError(
      'Could not extract any valid cookies from input. Expected _ui_key token, Cookie header, or DevTools cURL.',
      'INVALID_PARAMETERS'
    );
  }

  return {
    cookies,
    ...(userAgent ? { userAgent } : {}),
  };
}

/**
 * Per-domain async-locked cookie jar storing `_ui_key`, `_cmuid`, and `wdctx`.
 */
export class LokalnieCookieJar {
  private readonly store = new Map<LokalnieDomain, Map<string, string>>();
  private readonly userAgents = new Map<LokalnieDomain, string>();
  private lockQueue: Promise<unknown> = Promise.resolve();

  private withLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.lockQueue.then(operation, operation);
    this.lockQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private getDomainMap(domain: LokalnieDomain): Map<string, string> {
    let map = this.store.get(domain);
    if (!map) {
      map = new Map<string, string>();
      this.store.set(domain, map);
    }
    return map;
  }

  /**
   * Ingests HTTP `Set-Cookie` headers into the domain's cookie store.
   * Callers MUST verify the response is NOT a WAF challenge before calling this method.
   */
  public async ingestSetCookieHeaders(
    domain: LokalnieDomain,
    setCookieHeader: string | string[] | undefined,
    options?: {
      blockedCookieNames?: ReadonlySet<string>;
      preventDeletionCookieNames?: ReadonlySet<string>;
    }
  ): Promise<string[]> {
    if (!setCookieHeader) {
      return [];
    }
    const headers = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    return this.withLock(() => {
      const map = this.getDomainMap(domain);
      const changed: string[] = [];

      for (const rawHeader of headers) {
        if (typeof rawHeader !== 'string' || !rawHeader.trim()) {
          continue;
        }
        const parts = rawHeader.split(';');
        const first = parts[0]?.trim();
        if (!first) {
          continue;
        }
        const eqIdx = first.indexOf('=');
        if (eqIdx <= 0) {
          continue;
        }
        const name = first.slice(0, eqIdx).trim();
        const value = first.slice(eqIdx + 1).trim();
        if (!name) {
          continue;
        }
        if (options?.blockedCookieNames?.has(name)) {
          continue;
        }

        let expired = value === '';
        for (const attr of parts.slice(1)) {
          const trimmedAttr = attr.trim();
          const attrEq = trimmedAttr.indexOf('=');
          if (attrEq <= 0) {
            continue;
          }
          const attrName = trimmedAttr.slice(0, attrEq).trim().toLowerCase();
          const attrVal = trimmedAttr.slice(attrEq + 1).trim();
          if (attrName === 'max-age') {
            const maxAge = Number(attrVal);
            if (!Number.isNaN(maxAge) && maxAge <= 0) {
              expired = true;
            }
          } else if (attrName === 'expires') {
            const expMs = Date.parse(attrVal);
            if (!Number.isNaN(expMs) && expMs <= Date.now()) {
              expired = true;
            }
          }
        }

        if (expired) {
          if (options?.preventDeletionCookieNames?.has(name)) {
            continue;
          }
          map.delete(name);
        } else {
          map.set(name, value);
        }
        changed.push(name);
      }

      return changed;
    });
  }

  /**
   * Formats the `Cookie` request header for `domain` (or `undefined` when empty).
   */
  public async getCookieHeader(domain: LokalnieDomain = DEFAULT_DOMAIN): Promise<string | undefined> {
    return this.withLock(() => {
      const map = this.store.get(domain);
      if (!map || map.size === 0) {
        return undefined;
      }
      return Array.from(map.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    });
  }

  /**
   * Retrieves a single cookie value for `domain`.
   */
  public async getCookie(
    domain: LokalnieDomain,
    name: string
  ): Promise<string | undefined> {
    return this.withLock(() => this.store.get(domain)?.get(name));
  }

  /**
   * Returns a shallow copy of stored cookies for `domain`.
   */
  public async getCookiesSnapshot(domain: LokalnieDomain): Promise<Record<string, string>> {
    return this.withLock(() => Object.fromEntries(this.store.get(domain)?.entries() ?? []));
  }

  /**
   * Sets multiple cookies on `domain` (replacing existing values for those keys).
   */
  public async setCookies(
    domain: LokalnieDomain,
    cookies: Readonly<Record<string, string>>,
    replaceDomainCookies = false
  ): Promise<void> {
    return this.withLock(() => {
      const map = this.getDomainMap(domain);
      if (replaceDomainCookies) {
        map.clear();
      }
      for (const [k, v] of Object.entries(cookies)) {
        const key = k.trim();
        const val = v.trim();
        if (key && val) {
          map.set(key, val);
        }
      }
    });
  }

  /**
   * Clears stored cookies (and optional custom User-Agent) for `domain`, or all domains when omitted.
   */
  public async clear(domain?: LokalnieDomain): Promise<void> {
    return this.withLock(() => {
      if (domain) {
        this.store.delete(domain);
        this.userAgents.delete(domain);
      } else {
        this.store.clear();
        this.userAgents.clear();
      }
    });
  }

  /**
   * Returns stored cookie names (never values) for diagnostics.
   */
  public getCookieNames(domain: LokalnieDomain = DEFAULT_DOMAIN): string[] {
    return Array.from(this.store.get(domain)?.keys() ?? []);
  }

  /**
   * Associates a browser `User-Agent` (e.g. extracted from DevTools `cURL`) with `domain`.
   */
  public setUserAgent(domain: LokalnieDomain, userAgent: string | undefined): void {
    if (userAgent && userAgent.trim()) {
      this.userAgents.set(domain, userAgent.trim());
    } else {
      this.userAgents.delete(domain);
    }
  }

  /**
   * Retrieves any pinned `User-Agent` for `domain`.
   */
  public getUserAgent(domain: LokalnieDomain = DEFAULT_DOMAIN): string | undefined {
    return this.userAgents.get(domain);
  }
}

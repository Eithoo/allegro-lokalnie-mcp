/**
 * @fileoverview Session authentication manager for `allegro-lokalnie-mcp`.
 *
 * Implements the 4-tool OLX-parity auth lifecycle (`login_start`, `login_complete`,
 * `get_auth_status`, `logout`), headless `LOKALNIE_SESSION_COOKIE` env precedence,
 * and strict `current_user.id` verification so anonymous `_ui_key` cookies from `/oferty`
 * are never mistaken for authenticated sessions.
 */

import * as cheerio from 'cheerio';
import { DEFAULT_DOMAIN, getDomainConfig, type LokalnieDomain } from '../config/domains.js';
import type { LokalnieHttpClient } from '../http/client.js';
import { parseCookieString } from '../http/cookie-jar.js';
import { LokalnieApiError, LokalnieAuthError } from '../http/errors.js';
import type { RawDataConfig } from '../types/api.js';
import { decodeHtmlEntities, validateLokalnieHttpsUrl } from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import { AuthStorage, DEFAULT_SESSION_TTL_MS, type StoredSession } from './storage.js';

export interface LoginStartResult {
  domain: LokalnieDomain;
  authorizationUrl: string;
  loginPageUrl: string;
  instructions: string;
}

export interface LoginCompleteResult {
  domain: LokalnieDomain;
  authenticated: boolean;
  userId?: string;
  allegroId?: number;
  hasCsrfToken: boolean;
  cookieNames: string[];
  expiresAt: string;
  storagePath: string;
}

export interface AuthStatusResult {
  domain: LokalnieDomain;
  authenticated: boolean;
  source: 'env' | 'stored' | 'none';
  isExpired: boolean;
  userId?: string;
  allegroId?: number;
  hasCsrfToken: boolean;
  cookieNames: string[];
  expiresAt?: string;
  expiresInSeconds?: number;
  remoteVerified?: boolean;
  storagePath: string;
}

export interface ExtractedHtmlAuthState {
  readonly authenticated: boolean;
  readonly userId?: string;
  readonly allegroId?: number;
  readonly csrfToken?: string;
  readonly hasUserToken: boolean;
}

/**
 * Extracts `data-config.current_user` and `<meta name="csrf-token">` using `cheerio`.
 * Strictly distinguishes anonymous `current_user: {}` from authenticated sessions with non-empty `id`.
 */
export function extractAuthStateFromHtml(html: string): ExtractedHtmlAuthState {
  const $ = cheerio.load(html);
  const csrfToken = $('meta[name="csrf-token"]').attr('content')?.trim() || undefined;
  const rawConfig = $('html').attr('data-config');

  if (!rawConfig) {
    return {
      authenticated: false,
      csrfToken,
      hasUserToken: false,
    };
  }

  let parsed: RawDataConfig | undefined;
  try {
    parsed = JSON.parse(decodeHtmlEntities(rawConfig)) as RawDataConfig;
  } catch {
    return {
      authenticated: false,
      csrfToken,
      hasUserToken: false,
    };
  }

  const userId =
    typeof parsed.current_user?.id === 'string' && parsed.current_user.id.trim().length > 0
      ? parsed.current_user.id.trim()
      : undefined;
  const allegroId =
    typeof parsed.current_user?.allegro_id === 'number'
      ? parsed.current_user.allegro_id
      : undefined;
  const hasUserToken =
    typeof parsed.user_token === 'string' && parsed.user_token.trim().length > 0;

  return {
    authenticated: Boolean(userId),
    userId,
    allegroId,
    csrfToken,
    hasUserToken,
  };
}

/**
 * Coordinates Allegro Lokalnie authentication, session hydration, CSRF resolution, and logout.
 */
export class AuthManager {
  private readonly httpClient: LokalnieHttpClient;
  private readonly storage: AuthStorage;
  private readonly csrfTokens = new Map<LokalnieDomain, string>();
  private readonly verifiedUserIds = new Map<LokalnieDomain, string>();
  private readonly verifiedEnvCookies = new Map<LokalnieDomain, string>();
  private readonly sessionLocks = new Map<LokalnieDomain, Promise<void>>();

  constructor(httpClient: LokalnieHttpClient, storage = new AuthStorage()) {
    this.httpClient = httpClient;
    this.storage = storage;
  }

  private async withSessionLock<T>(domain: LokalnieDomain, operation: () => Promise<T>): Promise<T> {
    const previous = this.sessionLocks.get(domain) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.sessionLocks.set(domain, current);
    try {
      await previous;
      return await operation();
    } finally {
      release();
      if (this.sessionLocks.get(domain) === current) {
        this.sessionLocks.delete(domain);
      }
    }
  }

  private getEnvSessionCookie(): string | undefined {
    const raw = process.env.LOKALNIE_SESSION_COOKIE?.trim();
    return raw && raw.length > 0 ? raw : undefined;
  }

  public startLogin(domain: LokalnieDomain = DEFAULT_DOMAIN): LoginStartResult {
    const config = getDomainConfig(domain);
    const authorizationUrl = `${config.baseUrl}/auth/allegro`;
    const loginPageUrl = `${config.baseUrl}/logowanie`;

    return {
      domain,
      authorizationUrl,
      loginPageUrl,
      instructions: [
        `Allegro Lokalnie uses Allegro OAuth + a 30-day HttpOnly _ui_key session cookie.`,
        ``,
        `Option 1 (Recommended — _ui_key / Cookie / DevTools cURL):`,
        `1. Open ${loginPageUrl} (or ${authorizationUrl}) in your browser and sign in.`,
        `2. Open DevTools -> Application -> Cookies (for ${config.baseUrl}) and copy the _ui_key cookie value, OR right-click any authenticated request in Network -> Copy as cURL.`,
        `3. Call login_complete with that _ui_key token, Cookie header, or cURL command.`,
        ``,
        `Option 2 (Callback URL):`,
        `If you capture the fleeting ${config.baseUrl}/auth/allegro/callback?code=... URL before redirect, pass it to login_complete.`,
        ``,
        `Headless Linux / Docker daemon option:`,
        `Set LOKALNIE_SESSION_COOKIE="_ui_key=..." in your environment (takes precedence over auth.json).`,
      ].join('\n'),
    };
  }

  public async completeLogin(
    input: string | { credential?: string; redirectUrlOrCode?: string },
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<LoginCompleteResult> {
    const rawCredential =
      typeof input === 'string'
        ? input.trim()
        : (input.credential ?? input.redirectUrlOrCode ?? '').trim();

    if (!rawCredential) {
      throw new LokalnieAuthError(
        'Provide an _ui_key cookie, Cookie header string, DevTools cURL, or OAuth callback URL to complete login.'
      );
    }

    const config = getDomainConfig(domain);

    return this.withSessionLock(domain, async () => {
      const jar = this.httpClient.getCookieJar();
      const priorCookies = await jar.getCookiesSnapshot(domain);
      const priorUa = jar.getUserAgent(domain);

      try {
        let importedCookies: Record<string, string>;
        let importedUa: string | undefined;

        if (/^https?:\/\//i.test(rawCredential)) {
          const validated = validateLokalnieHttpsUrl(rawCredential);
          const parsedUrl = new URL(validated.url);
          if (!parsedUrl.pathname.startsWith('/auth/allegro/callback')) {
            throw new LokalnieAuthError(
              `URL "${parsedUrl.origin}${parsedUrl.pathname}" is not an Allegro Lokalnie OAuth callback URL (/auth/allegro/callback). Pass _ui_key, Cookie, or DevTools cURL instead.`
            );
          }
          const cbRes = await this.httpClient.requestText({
            url: validated.url,
            method: 'GET',
            domain,
            followRedirect: false,
            allowRedirectResponse: true,
          });
          const callbackJar = await jar.getCookiesSnapshot(domain);
          if (!callbackJar._ui_key) {
            throw new LokalnieAuthError(
              `OAuth callback (HTTP ${cbRes.statusCode}) did not issue an authenticated _ui_key cookie (the browser likely already consumed ?code=...). Copy _ui_key or DevTools cURL and pass it to login_complete.`
            );
          }
          importedCookies = callbackJar;
        } else {
          const parsed = parseCookieString(rawCredential);
          if (!parsed.cookies._ui_key) {
            throw new LokalnieAuthError(
              'Input did not contain an _ui_key cookie. Copy _ui_key from DevTools -> Application -> Cookies or copy a full Cookie/cURL from an authenticated request.'
            );
          }
          importedCookies = parsed.cookies;
          importedUa = parsed.userAgent;
          await jar.setCookies(domain, importedCookies, true);
          if (importedUa) {
            jar.setUserAgent(domain, importedUa);
          }
        }

        const verified = await this.verifySessionRemote(domain);
        const now = Date.now();
        const mergedCookies = await jar.getCookiesSnapshot(domain);

        const session: StoredSession = {
          domain,
          cookies: mergedCookies,
          csrfToken: verified.csrfToken,
          userId: verified.userId,
          allegroId: verified.allegroId,
          userAgent: importedUa ?? priorUa,
          obtainedAt: now,
          verifiedAt: now,
          expiresAt: now + DEFAULT_SESSION_TTL_MS,
        };

        await this.storage.saveSession(session);
        if (verified.csrfToken) {
          this.csrfTokens.set(domain, verified.csrfToken);
        } else {
          this.csrfTokens.delete(domain);
        }
        if (verified.userId) {
          this.verifiedUserIds.set(domain, verified.userId);
        } else {
          this.verifiedUserIds.delete(domain);
        }

        logger.info(`Successfully verified and saved Allegro Lokalnie session for ${domain}`);

        return {
          domain,
          authenticated: true,
          userId: verified.userId,
          allegroId: verified.allegroId,
          hasCsrfToken: Boolean(verified.csrfToken),
          cookieNames: Object.keys(mergedCookies),
          expiresAt: new Date(session.expiresAt).toISOString(),
          storagePath: this.storage.getFilePath(),
        };
      } catch (error) {
        // Restore prior jar state on failed verification so anonymous/existing state stays clean
        await jar.setCookies(domain, priorCookies, true);
        jar.setUserAgent(domain, priorUa);
        if (error instanceof LokalnieAuthError) {
          throw error;
        }
        if (error instanceof LokalnieApiError) {
          throw new LokalnieAuthError(
            `Session verification failed for ${config.domain} (HTTP ${error.statusCode}).`,
            { cause: error }
          );
        }
        throw error;
      }
    });
  }

  private async verifySessionRemote(domain: LokalnieDomain): Promise<ExtractedHtmlAuthState> {
    const config = getDomainConfig(domain);
    const verifyUrl = `${config.baseUrl}/konto/oferty/obserwowane`;
    const res = await this.httpClient.requestText({
      url: verifyUrl,
      method: 'GET',
      domain,
      followRedirect: false,
      allowRedirectResponse: true,
    });

    if (res.statusCode >= 300 && res.statusCode < 400) {
      const rawLoc = res.headers.location ?? res.headers.Location;
      const loc = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
      throw new LokalnieAuthError(
        `Session cookie is expired or rejected by ${domain} (redirected to ${loc ?? 'login'}). Please obtain a fresh _ui_key.`
      );
    }

    const extracted = extractAuthStateFromHtml(res.body);
    if (!extracted.authenticated) {
      throw new LokalnieAuthError(
        `Session cookie is not authenticated on ${domain}: data-config.current_user.id is missing (anonymous _ui_key cookies cannot access account actions).`
      );
    }

    return extracted;
  }

  public async getAuthStatus(
    domain: LokalnieDomain = DEFAULT_DOMAIN,
    verifyRemote = false
  ): Promise<AuthStatusResult> {
    const checkStatus = async (): Promise<AuthStatusResult> => {
      const storagePath = this.storage.getFilePath();
      const envRaw = this.getEnvSessionCookie();

      if (envRaw) {
        let parsed: ReturnType<typeof parseCookieString>;
        try {
          parsed = parseCookieString(envRaw);
        } catch {
          return {
            domain,
            authenticated: false,
            source: 'env',
            isExpired: false,
            hasCsrfToken: false,
            cookieNames: [],
            ...(verifyRemote ? { remoteVerified: false } : {}),
            storagePath,
          };
        }

        const cookieNames = Object.keys(parsed.cookies);
        if (!parsed.cookies._ui_key) {
          return {
            domain,
            authenticated: false,
            source: 'env',
            isExpired: false,
            hasCsrfToken: false,
            cookieNames,
            ...(verifyRemote ? { remoteVerified: false } : {}),
            storagePath,
          };
        }

        if (verifyRemote) {
          await this.httpClient.getCookieJar().setCookies(domain, parsed.cookies);
          if (parsed.userAgent) {
            this.httpClient.getCookieJar().setUserAgent(domain, parsed.userAgent);
          }
          try {
            const verified = await this.verifySessionRemote(domain);
            if (verified.csrfToken) {
              this.csrfTokens.set(domain, verified.csrfToken);
            } else {
              this.csrfTokens.delete(domain);
            }
            if (verified.userId) {
              this.verifiedUserIds.set(domain, verified.userId);
            }
            this.verifiedEnvCookies.set(domain, envRaw);
            return {
              domain,
              authenticated: true,
              source: 'env',
              isExpired: false,
              userId: verified.userId,
              allegroId: verified.allegroId,
              hasCsrfToken: Boolean(verified.csrfToken),
              cookieNames,
              remoteVerified: true,
              storagePath,
            };
          } catch {
            return {
              domain,
              authenticated: false,
              source: 'env',
              isExpired: true,
              hasCsrfToken: false,
              cookieNames,
              remoteVerified: false,
              storagePath,
            };
          }
        }

        const envMatchesVerified = this.verifiedEnvCookies.get(domain) === envRaw;
        return {
          domain,
          authenticated: true,
          source: 'env',
          isExpired: false,
          userId: envMatchesVerified ? this.verifiedUserIds.get(domain) : undefined,
          hasCsrfToken: envMatchesVerified ? this.csrfTokens.has(domain) : false,
          cookieNames,
          storagePath,
        };
      }

      const stored = await this.storage.getSession(domain);
      if (!stored || !stored.cookies._ui_key || !stored.userId) {
        return {
          domain,
          authenticated: false,
          source: 'none',
          isExpired: false,
          hasCsrfToken: false,
          cookieNames: this.httpClient.getCookieJar().getCookieNames(domain),
          storagePath,
        };
      }

      const now = Date.now();
      const remainingMs = stored.expiresAt - now;
      const isExpired = remainingMs <= 0;

      if (verifyRemote && !isExpired) {
        await this.httpClient.getCookieJar().setCookies(domain, stored.cookies);
        if (stored.userAgent) {
          this.httpClient.getCookieJar().setUserAgent(domain, stored.userAgent);
        }
        try {
          const verified = await this.verifySessionRemote(domain);
          if (verified.csrfToken) {
            this.csrfTokens.set(domain, verified.csrfToken);
          } else {
            this.csrfTokens.delete(domain);
          }
          return {
            domain,
            authenticated: true,
            source: 'stored',
            isExpired: false,
            userId: verified.userId,
            allegroId: verified.allegroId,
            hasCsrfToken: Boolean(verified.csrfToken),
            cookieNames: Object.keys(stored.cookies),
            expiresAt: new Date(stored.expiresAt).toISOString(),
            expiresInSeconds: Math.max(0, Math.floor(remainingMs / 1000)),
            remoteVerified: true,
            storagePath,
          };
        } catch {
          return {
            domain,
            authenticated: false,
            source: 'stored',
            isExpired: true,
            userId: stored.userId,
            hasCsrfToken: Boolean(stored.csrfToken),
            cookieNames: Object.keys(stored.cookies),
            expiresAt: new Date(stored.expiresAt).toISOString(),
            expiresInSeconds: 0,
            remoteVerified: false,
            storagePath,
          };
        }
      }

      return {
        domain,
        authenticated: !isExpired,
        source: 'stored',
        isExpired,
        userId: stored.userId,
        allegroId: stored.allegroId,
        hasCsrfToken: Boolean(stored.csrfToken ?? this.csrfTokens.get(domain)),
        cookieNames: Object.keys(stored.cookies),
        expiresAt: new Date(stored.expiresAt).toISOString(),
        expiresInSeconds: Math.max(0, Math.floor(remainingMs / 1000)),
        storagePath,
      };
    };

    return verifyRemote ? this.withSessionLock(domain, checkStatus) : checkStatus();
  }

  public async logout(domain?: LokalnieDomain): Promise<{
    cleared: boolean;
    storagePath: string;
    envSessionActive: boolean;
  }> {
    const envSessionActive = Boolean(this.getEnvSessionCookie());

    if (domain) {
      const cleared = await this.withSessionLock(domain, async () => {
        const removed = await this.storage.clearDomain(domain);
        await this.httpClient.getCookieJar().clear(domain);
        this.csrfTokens.delete(domain);
        this.verifiedUserIds.delete(domain);
        this.verifiedEnvCookies.delete(domain);
        return removed;
      });
      return { cleared, storagePath: this.storage.getFilePath(), envSessionActive };
    }

    const cleared = await this.withSessionLock(DEFAULT_DOMAIN, async () => {
      await this.storage.clearAll();
      await this.httpClient.getCookieJar().clear();
      this.csrfTokens.clear();
      this.verifiedUserIds.clear();
      this.verifiedEnvCookies.clear();
      return true;
    });
    return { cleared, storagePath: this.storage.getFilePath(), envSessionActive };
  }

  /**
   * Non-throwing hint indicating whether an authenticated session is configured (env or valid stored session).
   * NEVER treats an anonymous `_ui_key` cookie alone as authenticated.
   */
  public async isAuthenticatedHint(domain: LokalnieDomain = DEFAULT_DOMAIN): Promise<boolean> {
    const envRaw = this.getEnvSessionCookie();
    if (envRaw) {
      try {
        const parsed = parseCookieString(envRaw);
        if (parsed.cookies._ui_key) {
          return true;
        }
      } catch {
        // Ignore malformed env cookie in hint check
      }
    }

    const stored = await this.storage.getSession(domain);
    return Boolean(
      stored && stored.cookies._ui_key && stored.userId && stored.expiresAt > Date.now()
    );
  }

  /**
   * Ensures an authenticated session is loaded into `httpClient.getCookieJar()`.
   * Gives strict precedence to `LOKALNIE_SESSION_COOKIE` so expired `auth.json` never overrides it.
   *
   * @throws {LokalnieAuthError} If no authenticated session exists or refresh fails.
   */
  public async ensureAuthenticatedSession(
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<{ userId?: string; csrfToken?: string }> {
    return this.withSessionLock(domain, async () => {
      const jar = this.httpClient.getCookieJar();
      const envRaw = this.getEnvSessionCookie();

      // 1. Env var takes precedence over disk storage (expired auth.json must NEVER override env var)
      if (envRaw) {
        const parsed = parseCookieString(envRaw);
        if (parsed.cookies._ui_key) {
          await jar.setCookies(domain, parsed.cookies);
          if (parsed.userAgent) {
            jar.setUserAgent(domain, parsed.userAgent);
          }
          const envChanged = this.verifiedEnvCookies.get(domain) !== envRaw;
          if (envChanged || !this.verifiedUserIds.has(domain) || !this.csrfTokens.has(domain)) {
            const verified = await this.verifySessionRemote(domain);
            if (verified.userId) {
              this.verifiedUserIds.set(domain, verified.userId);
            } else {
              this.verifiedUserIds.delete(domain);
            }
            if (verified.csrfToken) {
              this.csrfTokens.set(domain, verified.csrfToken);
            } else {
              this.csrfTokens.delete(domain);
            }
            this.verifiedEnvCookies.set(domain, envRaw);
          }
          return {
            userId: this.verifiedUserIds.get(domain),
            csrfToken: this.csrfTokens.get(domain),
          };
        }
      }

      // 2. Stored session on disk
      const stored = await this.storage.getSession(domain);
      if (stored && stored.cookies._ui_key && stored.userId && stored.expiresAt > Date.now()) {
        await jar.setCookies(domain, stored.cookies);
        if (stored.userAgent) {
          jar.setUserAgent(domain, stored.userAgent);
        }
        if (stored.csrfToken) {
          this.csrfTokens.set(domain, stored.csrfToken);
        }
        this.verifiedUserIds.set(domain, stored.userId);
        return {
          userId: stored.userId,
          csrfToken: this.csrfTokens.get(domain) ?? stored.csrfToken,
        };
      }

      // 3. Optional Post-v1 SessionRefreshProvider hook
      const refresher = this.httpClient.getSessionRefreshProvider();
      if (refresher) {
        const refreshedCookie = await refresher.refreshSession({
          domain,
          reason: stored ? 'expired' : 'unauthorized',
        });
        if (refreshedCookie) {
          const parsed = parseCookieString(refreshedCookie);
          if (parsed.cookies._ui_key) {
            await jar.setCookies(domain, parsed.cookies);
            const verified = await this.verifySessionRemote(domain);
            const now = Date.now();
            await this.storage.saveSession({
              domain,
              cookies: await jar.getCookiesSnapshot(domain),
              csrfToken: verified.csrfToken,
              userId: verified.userId,
              allegroId: verified.allegroId,
              obtainedAt: now,
              verifiedAt: now,
              expiresAt: now + DEFAULT_SESSION_TTL_MS,
            });
            if (verified.csrfToken) {
              this.csrfTokens.set(domain, verified.csrfToken);
            }
            if (verified.userId) {
              this.verifiedUserIds.set(domain, verified.userId);
            }
            return {
              userId: verified.userId,
              csrfToken: verified.csrfToken,
            };
          }
        }
      }

      throw new LokalnieAuthError(
        `Not authenticated for ${domain}. Run login_start and login_complete (or set LOKALNIE_SESSION_COOKIE).`
      );
    });
  }

  public getCachedCsrfToken(domain: LokalnieDomain = DEFAULT_DOMAIN): string | undefined {
    return this.csrfTokens.get(domain);
  }

  public setCachedCsrfToken(domain: LokalnieDomain, token: string): void {
    if (token && token.trim()) {
      this.csrfTokens.set(domain, token.trim());
    }
  }

  /**
   * Returns a cached CSRF token or fetches the homepage to obtain a fresh `<meta name="csrf-token">`.
   */
  public async ensureCsrfToken(domain: LokalnieDomain = DEFAULT_DOMAIN): Promise<string> {
    const existing = this.csrfTokens.get(domain);
    if (existing) {
      return existing;
    }

    const config = getDomainConfig(domain);
    const res = await this.httpClient.requestText({
      url: `${config.baseUrl}/`,
      method: 'GET',
      domain,
    });
    const extracted = extractAuthStateFromHtml(res.body);
    if (!extracted.csrfToken) {
      throw new LokalnieApiError(
        `Could not extract <meta name="csrf-token"> from ${config.baseUrl}/`,
        res.statusCode,
        `${config.baseUrl}/`
      );
    }
    this.csrfTokens.set(domain, extracted.csrfToken);
    return extracted.csrfToken;
  }

  /**
   * Fetches an authenticated account HTML page (`/konto/*`) without following
   * login redirects, throwing `LokalnieAuthError` if the session was revoked server-side.
   */
  public async fetchAuthenticatedHtml(
    url: string,
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<string> {
    await this.ensureAuthenticatedSession(domain);

    const res = await this.httpClient.requestText({
      url,
      method: 'GET',
      domain,
      followRedirect: false,
      allowRedirectResponse: true,
    });

    if (res.statusCode >= 300 && res.statusCode < 400) {
      this.verifiedEnvCookies.delete(domain);
      this.csrfTokens.delete(domain);
      throw new LokalnieAuthError(
        `Session is no longer authenticated on ${domain} (HTTP ${res.statusCode} redirect from ${url}). Re-authenticate with login_complete.`
      );
    }

    const extracted = extractAuthStateFromHtml(res.body);
    if (!extracted.authenticated) {
      this.verifiedEnvCookies.delete(domain);
      this.csrfTokens.delete(domain);
      throw new LokalnieAuthError(
        `Session is anonymous or revoked on ${domain} while accessing ${url}: data-config.current_user.id is missing.`
      );
    }

    if (extracted.csrfToken) {
      this.csrfTokens.set(domain, extracted.csrfToken);
    }
    if (extracted.userId) {
      this.verifiedUserIds.set(domain, extracted.userId);
    }
    return res.body;
  }
}

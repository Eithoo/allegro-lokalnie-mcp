/**
 * @fileoverview Session authentication manager for `allegro-lokalnie-mcp`.
 *
 * Implements the 4-tool OLX-parity auth lifecycle (`login_start`, `login_complete`,
 * `get_auth_status`, `logout`), headless `LOKALNIE_SESSION_COOKIE` env precedence,
 * and strict `current_user.id` verification so anonymous `_ui_key` cookies from `/oferty`
 * are never mistaken for authenticated sessions.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { parse } from 'node-html-parser';
import {
  DEFAULT_DOMAIN,
  SUPPORTED_DOMAINS,
  getDomainConfig,
  type LokalnieDomain,
} from '../config/domains.js';
import type { LokalnieHttpClient, SessionRefreshReason } from '../http/client.js';
import { parseCookieString } from '../http/cookie-jar.js';
import { LokalnieApiError, LokalnieAuthError, LokalnieWafError } from '../http/errors.js';
import type { RawDataConfig } from '../types/api.js';
import {
  decodeHtmlEntities,
  validateLokalnieHttpsUrl,
} from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import { redactSensitiveText } from '../utils/redact.js';
import { SessionAlertNotifier } from './alerts.js';
import { ExecFileSessionRefreshProvider } from './refresh-providers.js';
import { AuthStorage, DEFAULT_SESSION_TTL_MS, type StoredSession } from './storage.js';

export const DEFAULT_REFRESH_COOLDOWN_MS = 30 * 60_000;
export const DEFAULT_EXPIRY_ALERT_HOURS = 48;
export const MIN_KEEPALIVE_INTERVAL_MS = 15 * 60_000;
export const MAX_TIMER_MS = 2_147_483_647;

export interface AuthManagerOptions {
  storage?: AuthStorage;
  alertNotifier?: SessionAlertNotifier;
  refreshCooldownMs?: number;
  expiryAlertHours?: number;
}

export interface WithAuthRetryOptions {
  allowRetryOnAuthFailure?: boolean;
}

export interface AuthStatusAutoRefreshInfo {
  enabled: boolean;
  mode: 'custom' | 'cmd' | 'disabled';
  cooldownActive: boolean;
  cooldownUntil?: string;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  requiresManualIntervention?: boolean;
}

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
  autoRefresh?: AuthStatusAutoRefreshInfo;
}

export interface ExtractedHtmlAuthState {
  readonly authenticated: boolean;
  readonly userId?: string;
  readonly allegroId?: number;
  readonly csrfToken?: string;
  readonly hasUserToken: boolean;
}

/**
 * Extracts `data-config.current_user` and `<meta name="csrf-token">` using `node-html-parser`.
 * Strictly distinguishes anonymous `current_user: {}` from authenticated sessions with non-empty `id`.
 */
export function extractAuthStateFromHtml(html: string): ExtractedHtmlAuthState {
  const root = parse(html);
  const csrfToken =
    root.querySelector('meta[name="csrf-token"]')?.getAttribute('content')?.trim() || undefined;
  const rawConfig = root.querySelector('html')?.getAttribute('data-config');

  if (!rawConfig) {
    return {
      authenticated: false,
      csrfToken,
      hasUserToken: false,
    };
  }

  let parsed: RawDataConfig | undefined;
  try {
    parsed = JSON.parse(rawConfig) as RawDataConfig;
  } catch {
    try {
      parsed = JSON.parse(decodeHtmlEntities(rawConfig)) as RawDataConfig;
    } catch {
      return {
        authenticated: false,
        csrfToken,
        hasUserToken: false,
      };
    }
  }

  const userId =
    typeof parsed?.current_user?.id === 'string' && parsed.current_user.id.trim().length > 0
      ? parsed.current_user.id.trim()
      : undefined;
  const allegroId =
    typeof parsed?.current_user?.allegro_id === 'number'
      ? parsed.current_user.allegro_id
      : undefined;
  const hasUserToken =
    typeof parsed?.user_token === 'string' && parsed.user_token.trim().length > 0;

  return {
    authenticated: Boolean(userId),
    userId,
    allegroId,
    csrfToken,
    hasUserToken,
  };
}

function resolveRefreshCooldownMs(explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    return explicit;
  }
  const rawEnv = process.env.LOKALNIE_AUTH_REFRESH_COOLDOWN_MS?.trim();
  if (rawEnv && /^\d+$/.test(rawEnv)) {
    const parsed = Number.parseInt(rawEnv, 10);
    if (parsed === 0) {
      return 0;
    }
    if (parsed > 0) {
      return Math.max(1_000, parsed);
    }
  }
  return DEFAULT_REFRESH_COOLDOWN_MS;
}

function resolveExpiryAlertHours(explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 1) {
    return explicit;
  }
  const rawEnv = process.env.LOKALNIE_EXPIRY_ALERT_HOURS?.trim();
  if (rawEnv) {
    const parsed = Number(rawEnv);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return DEFAULT_EXPIRY_ALERT_HOURS;
}

function resolveKeepAliveIntervalMs(explicit?: number): number | undefined {
  if (explicit !== undefined) {
    if (!Number.isFinite(explicit) || explicit <= 0) {
      return undefined;
    }
    return Math.min(MAX_TIMER_MS, Math.max(MIN_KEEPALIVE_INTERVAL_MS, explicit));
  }
  const rawEnv = process.env.LOKALNIE_KEEPALIVE_INTERVAL_MS?.trim();
  if (!rawEnv || !/^\d+$/.test(rawEnv)) {
    return undefined;
  }
  const parsed = Number.parseInt(rawEnv, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined;
  }
  return Math.min(MAX_TIMER_MS, Math.max(MIN_KEEPALIVE_INTERVAL_MS, parsed));
}

/**
 * Coordinates Allegro Lokalnie authentication, session hydration, CSRF resolution, and logout.
 */
export class AuthManager {
  private readonly httpClient: LokalnieHttpClient;
  private readonly storage: AuthStorage;
  private readonly alertNotifier: SessionAlertNotifier;
  private readonly refreshCooldownMs: number;
  private readonly expiryAlertHours: number;
  private readonly csrfTokens = new Map<LokalnieDomain, string>();
  private readonly verifiedUserIds = new Map<LokalnieDomain, string>();
  private readonly verifiedEnvCookies = new Map<LokalnieDomain, string>();
  private readonly loadedFileMtimeMs = new Map<LokalnieDomain, number>();
  private readonly reloadingFromDisk = new Set<LokalnieDomain>();
  private readonly sessionLocks = new Map<LokalnieDomain, Promise<void>>();
  private readonly sessionLockAls = new AsyncLocalStorage<Set<LokalnieDomain>>();
  private readonly sessionGenerations = new Map<LokalnieDomain, number>();
  private keepAliveTimer?: ReturnType<typeof setInterval>;
  private keepAliveRunning = false;

  constructor(
    httpClient: LokalnieHttpClient,
    storageOrOptions?: AuthStorage | AuthManagerOptions
  ) {
    const options: AuthManagerOptions =
      storageOrOptions instanceof AuthStorage
        ? { storage: storageOrOptions }
        : (storageOrOptions ?? {});

    this.httpClient = httpClient;
    this.storage = options.storage ?? new AuthStorage();
    this.alertNotifier = options.alertNotifier ?? new SessionAlertNotifier();
    this.refreshCooldownMs = resolveRefreshCooldownMs(options.refreshCooldownMs);
    this.expiryAlertHours = resolveExpiryAlertHours(options.expiryAlertHours);

    this.httpClient.setCookieIngestGuard((domain, meta) => {
      if (this.reloadingFromDisk.has(domain)) {
        return true;
      }
      const expectedUserId = this.verifiedUserIds.get(domain);
      if (!expectedUserId) {
        return true;
      }
      if (meta.statusCode < 200 || meta.statusCode >= 300) {
        return false;
      }
      if (typeof meta.body === 'string' && /<html\b[^>]*\bdata-config\s*=/i.test(meta.body)) {
        const extracted = extractAuthStateFromHtml(meta.body);
        if (!extracted.authenticated) {
          this.verifiedUserIds.delete(domain);
          this.bumpSessionGeneration(domain);
          return false;
        }
        if (extracted.userId !== expectedUserId) {
          return false;
        }
        return { allow: true, preventDeletionCookieNames: new Set(['_ui_key']) };
      }
      return { allow: true, blockedCookieNames: new Set(['_ui_key']) };
    });

    this.httpClient.setCookieUpdateListener(async (domain, cookies, changedNames, meta) => {
      const expectedUserId = this.verifiedUserIds.get(domain);
      const startGeneration = this.getSessionGeneration(domain);
      if (!expectedUserId || this.reloadingFromDisk.has(domain)) {
        return;
      }
      if (!meta || meta.statusCode < 200 || meta.statusCode >= 300) {
        return;
      }

      const body = meta.body;
      const hasDataConfigHtml =
        typeof body === 'string' &&
        body.includes('data-config') &&
        /<html\b[^>]*\bdata-config\s*=/i.test(body);

      if (hasDataConfigHtml) {
        const extracted = extractAuthStateFromHtml(body);
        if (!extracted.authenticated) {
          this.verifiedUserIds.delete(domain);
          this.bumpSessionGeneration(domain);
          return;
        }
        if (extracted.userId !== expectedUserId) {
          return;
        }

        const previousCsrfToken = this.csrfTokens.get(domain);
        if (extracted.csrfToken) {
          this.csrfTokens.set(domain, extracted.csrfToken);
        }

        if (this.getEnvSessionCookie()) {
          return;
        }

        if (
          changedNames.length === 0 &&
          (!extracted.csrfToken || extracted.csrfToken === previousCsrfToken)
        ) {
          return;
        }

        const allowUiKeyRotation = changedNames.includes('_ui_key');

        try {
          await this.runWithSessionLockIfNeeded(domain, async () => {
            if (
              this.getSessionGeneration(domain) !== startGeneration ||
              this.verifiedUserIds.get(domain) !== expectedUserId ||
              this.reloadingFromDisk.has(domain) ||
              this.getEnvSessionCookie()
            ) {
              return;
            }

            const result = await this.storage.updateSessionCookies(domain, cookies, {
              allowUiKeyRotation,
              expectedUserId,
              csrfToken: extracted.csrfToken,
            });
            if (result.updated) {
              await this.recordFileMtime(domain);
              if (result.uiKeyRotated) {
                this.bumpSessionGeneration(domain);
                logger.info(`Rotated _ui_key session cookie persisted to auth.json for ${domain}`, {
                  changedNames,
                });
              } else {
                logger.debug(`Updated session cookies in auth.json for ${domain}`, {
                  changedNames,
                });
              }
            }
          });
        } catch (error) {
          logger.warn(`Failed to persist rotated Set-Cookie values for ${domain}`, {
            error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
          });
        }
        return;
      }

      if (changedNames.length === 0 || this.getEnvSessionCookie()) {
        return;
      }

      try {
        await this.runWithSessionLockIfNeeded(domain, async () => {
          if (
            this.getSessionGeneration(domain) !== startGeneration ||
            this.verifiedUserIds.get(domain) !== expectedUserId ||
            this.reloadingFromDisk.has(domain) ||
            this.getEnvSessionCookie()
          ) {
            return;
          }

          const result = await this.storage.updateSessionCookies(domain, cookies, {
            allowUiKeyRotation: false,
            expectedUserId,
          });
          if (result.updated) {
            await this.recordFileMtime(domain);
            logger.debug(`Updated session cookies in auth.json for ${domain}`, {
              changedNames,
            });
          }
        });
      } catch (error) {
        logger.warn(`Failed to persist rotated Set-Cookie values for ${domain}`, {
          error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        });
      }
    });
  }

  public getSessionGeneration(domain: LokalnieDomain = DEFAULT_DOMAIN): number {
    return this.sessionGenerations.get(domain) ?? 0;
  }

  private bumpSessionGeneration(domain: LokalnieDomain): number {
    const next = this.getSessionGeneration(domain) + 1;
    this.sessionGenerations.set(domain, next);
    return next;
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
      const currentHeld = this.sessionLockAls.getStore();
      const nextSet = new Set(currentHeld ?? []);
      nextSet.add(domain);
      return await this.sessionLockAls.run(nextSet, operation);
    } finally {
      release();
      if (this.sessionLocks.get(domain) === current) {
        this.sessionLocks.delete(domain);
      }
    }
  }

  private async runWithSessionLockIfNeeded<T>(
    domain: LokalnieDomain,
    operation: () => Promise<T>
  ): Promise<T> {
    if (this.sessionLockAls.getStore()?.has(domain)) {
      return operation();
    }
    return this.withSessionLock(domain, operation);
  }

  private getEnvSessionCookie(): string | undefined {
    const raw = process.env.LOKALNIE_SESSION_COOKIE?.trim();
    return raw && raw.length > 0 ? raw : undefined;
  }

  private async recordFileMtime(domain: LokalnieDomain): Promise<void> {
    const mtime = await this.storage.getFileMtimeMs();
    if (mtime !== undefined) {
      this.loadedFileMtimeMs.set(domain, mtime);
    } else {
      this.loadedFileMtimeMs.delete(domain);
    }
  }

  private maybeNotifyExpiryWarning(domain: LokalnieDomain, stored: StoredSession): void {
    const remainingMs = stored.expiresAt - Date.now();
    if (remainingMs <= 0 || remainingMs > this.expiryAlertHours * 3_600_000) {
      return;
    }
    const remainingHours = Number((remainingMs / 3_600_000).toFixed(1));
    const expiresAt = new Date(stored.expiresAt).toISOString();
    void this.alertNotifier
      .notify('expiry_warning', domain, {
        message: `Allegro Lokalnie session for ${domain} expires in ~${remainingHours}h (${expiresAt}).`,
        expiresAt,
        remainingHours,
      })
      .catch(() => undefined);
  }

  private async syncJarFromDiskIfChanged(
    domain: LokalnieDomain
  ): Promise<StoredSession | undefined> {
    if (this.getEnvSessionCookie()) {
      return undefined;
    }

    const diskMtime = await this.storage.getFileMtimeMs();
    const knownMtime = this.loadedFileMtimeMs.get(domain);
    const stored = await this.storage.getSession(domain);
    const jar = this.httpClient.getCookieJar();

    if (diskMtime === undefined) {
      if (knownMtime !== undefined) {
        this.bumpSessionGeneration(domain);
        this.reloadingFromDisk.add(domain);
        try {
          await jar.clear(domain);
        } finally {
          this.reloadingFromDisk.delete(domain);
        }
        this.csrfTokens.delete(domain);
        this.verifiedUserIds.delete(domain);
        this.loadedFileMtimeMs.delete(domain);
      }
      return undefined;
    }

    const isValidStored = Boolean(
      stored && stored.cookies._ui_key && stored.userId && stored.expiresAt > Date.now()
    );

    if (diskMtime !== knownMtime || (!this.verifiedUserIds.has(domain) && isValidStored)) {
      if (isValidStored && stored) {
        this.bumpSessionGeneration(domain);
        this.reloadingFromDisk.add(domain);
        try {
          await jar.setCookies(domain, stored.cookies, true);
          jar.setUserAgent(domain, stored.userAgent);
        } finally {
          this.reloadingFromDisk.delete(domain);
        }
        if (stored.csrfToken) {
          this.csrfTokens.set(domain, stored.csrfToken);
        } else {
          this.csrfTokens.delete(domain);
        }
        this.verifiedUserIds.set(domain, stored.userId!);
        if (knownMtime !== undefined && diskMtime !== knownMtime) {
          logger.debug(`Reloaded updated session from auth.json for ${domain}`);
        }
      } else {
        this.bumpSessionGeneration(domain);
        this.verifiedUserIds.delete(domain);
        this.csrfTokens.delete(domain);
      }
      this.loadedFileMtimeMs.set(domain, diskMtime);
    }

    return stored;
  }

  private async buildAutoRefreshInfo(domain: LokalnieDomain): Promise<AuthStatusAutoRefreshInfo> {
    const provider = this.httpClient.getSessionRefreshProvider();
    const mode: AuthStatusAutoRefreshInfo['mode'] =
      provider instanceof ExecFileSessionRefreshProvider
        ? 'cmd'
        : provider
          ? 'custom'
          : 'disabled';
    const state = await this.storage.getAutoRefreshState(domain);
    const now = Date.now();
    const cooldownActive = Boolean(state?.cooldownUntil && state.cooldownUntil > now);

    return {
      enabled: mode !== 'disabled',
      mode,
      cooldownActive,
      ...(state?.cooldownUntil !== undefined
        ? { cooldownUntil: new Date(state.cooldownUntil).toISOString() }
        : {}),
      ...(state?.lastAttemptAt !== undefined
        ? { lastAttemptAt: new Date(state.lastAttemptAt).toISOString() }
        : {}),
      ...(state?.lastSuccessAt !== undefined
        ? { lastSuccessAt: new Date(state.lastSuccessAt).toISOString() }
        : {}),
      ...(state?.lastError ? { lastError: redactSensitiveText(state.lastError) } : {}),
      ...(state?.requiresManualIntervention !== undefined
        ? { requiresManualIntervention: state.requiresManualIntervention }
        : {}),
    };
  }

  public getAlertNotifier(): SessionAlertNotifier {
    return this.alertNotifier;
  }

  public isKeepAliveEnabled(): boolean {
    return this.keepAliveTimer !== undefined;
  }

  public startKeepAlive(intervalMs?: number, domain: LokalnieDomain = DEFAULT_DOMAIN): boolean {
    this.stopKeepAlive();
    const effectiveInterval = resolveKeepAliveIntervalMs(intervalMs);
    if (effectiveInterval === undefined) {
      return false;
    }

    const config = getDomainConfig(domain);
    this.keepAliveTimer = setInterval(() => {
      if (this.keepAliveRunning) {
        return;
      }
      this.keepAliveRunning = true;
      void (async () => {
        try {
          if (!(await this.isAuthenticatedHint(domain))) {
            return;
          }
          if (this.httpClient.getWafStatus(domain).blocked) {
            return;
          }
          await this.fetchAuthenticatedHtml(`${config.baseUrl}/konto/oferty/obserwowane`, domain);
        } catch (error) {
          logger.warn('Keep-alive heartbeat check failed', {
            domain,
            error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
          });
        } finally {
          this.keepAliveRunning = false;
        }
      })();
    }, effectiveInterval);

    if (typeof this.keepAliveTimer.unref === 'function') {
      this.keepAliveTimer.unref();
    }
    return true;
  }

  public stopKeepAlive(): void {
    if (this.keepAliveTimer !== undefined) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = undefined;
    }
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

      this.bumpSessionGeneration(domain);
      this.reloadingFromDisk.add(domain);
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

        const previousAutoRefresh = await this.storage.getAutoRefreshState(domain);
        await this.storage.saveSession(session);
        await this.storage.clearAutoRefreshState(domain);
        await this.recordFileMtime(domain);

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

        if (previousAutoRefresh?.requiresManualIntervention) {
          void this.alertNotifier
            .notify('refresh_recovered', domain, {
              message: `Allegro Lokalnie session for ${domain} recovered via manual login.`,
              expiresAt: new Date(session.expiresAt).toISOString(),
            })
            .catch(() => undefined);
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
      } finally {
        this.reloadingFromDisk.delete(domain);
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
          const jar = this.httpClient.getCookieJar();
          const priorCookies = await jar.getCookiesSnapshot(domain);
          const priorUa = jar.getUserAgent(domain);
          this.reloadingFromDisk.add(domain);
          try {
            await jar.setCookies(domain, parsed.cookies, true);
            jar.setUserAgent(domain, parsed.userAgent);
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
          } catch (error) {
            await jar.setCookies(domain, priorCookies, true);
            jar.setUserAgent(domain, priorUa);

            if (error instanceof LokalnieWafError) {
              throw error;
            }

            const isTrueAuthFailure =
              error instanceof LokalnieAuthError ||
              (error instanceof LokalnieApiError &&
                (error.statusCode === 401 ||
                  error.statusCode === 403 ||
                  (error.statusCode >= 300 && error.statusCode < 400)));

            if (isTrueAuthFailure) {
              this.bumpSessionGeneration(domain);
              this.verifiedUserIds.delete(domain);
              this.csrfTokens.delete(domain);
              this.verifiedEnvCookies.delete(domain);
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

            const envMatchesVerified = this.verifiedEnvCookies.get(domain) === envRaw;
            const verifiedUserId = this.verifiedUserIds.get(domain);
            return {
              domain,
              authenticated: envMatchesVerified,
              source: 'env',
              isExpired: false,
              ...(envMatchesVerified && verifiedUserId ? { userId: verifiedUserId } : {}),
              hasCsrfToken: envMatchesVerified ? this.csrfTokens.has(domain) : false,
              cookieNames,
              remoteVerified: false,
              storagePath,
            };
          } finally {
            this.reloadingFromDisk.delete(domain);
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
        this.maybeNotifyExpiryWarning(domain, stored);
        const jar = this.httpClient.getCookieJar();
        const priorCookies = await jar.getCookiesSnapshot(domain);
        const priorUa = jar.getUserAgent(domain);
        this.reloadingFromDisk.add(domain);
        try {
          await jar.setCookies(domain, stored.cookies, true);
          jar.setUserAgent(domain, stored.userAgent);
          const verified = await this.verifySessionRemote(domain);
          if (verified.csrfToken) {
            this.csrfTokens.set(domain, verified.csrfToken);
          } else {
            this.csrfTokens.delete(domain);
          }
          if (verified.userId) {
            this.verifiedUserIds.set(domain, verified.userId);
          }
          if (verified.csrfToken && verified.csrfToken !== stored.csrfToken) {
            const csrfSave = await this.storage.updateSessionCookies(
              domain,
              {},
              { expectedUserId: verified.userId, csrfToken: verified.csrfToken }
            );
            if (csrfSave.updated) {
              await this.recordFileMtime(domain);
            }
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
        } catch (error) {
          await jar.setCookies(domain, priorCookies, true);
          jar.setUserAgent(domain, priorUa);

          if (error instanceof LokalnieWafError) {
            throw error;
          }

          const isTrueAuthFailure =
            error instanceof LokalnieAuthError ||
            (error instanceof LokalnieApiError &&
              (error.statusCode === 401 ||
                error.statusCode === 403 ||
                (error.statusCode >= 300 && error.statusCode < 400)));

          if (isTrueAuthFailure) {
            this.bumpSessionGeneration(domain);
            this.verifiedUserIds.delete(domain);
            this.csrfTokens.delete(domain);
            this.verifiedEnvCookies.delete(domain);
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

          return {
            domain,
            authenticated: true,
            source: 'stored',
            isExpired: false,
            userId: stored.userId,
            allegroId: stored.allegroId,
            hasCsrfToken: Boolean(stored.csrfToken ?? this.csrfTokens.get(domain)),
            cookieNames: Object.keys(stored.cookies),
            expiresAt: new Date(stored.expiresAt).toISOString(),
            expiresInSeconds: Math.max(0, Math.floor(remainingMs / 1000)),
            remoteVerified: false,
            storagePath,
          };
        } finally {
          this.reloadingFromDisk.delete(domain);
        }
      }

      if (!isExpired) {
        this.maybeNotifyExpiryWarning(domain, stored);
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

    const runCheck = async (): Promise<AuthStatusResult> => {
      const result = await checkStatus();
      const autoRefresh = await this.buildAutoRefreshInfo(domain);
      return { ...result, autoRefresh };
    };

    return verifyRemote ? this.withSessionLock(domain, runCheck) : runCheck();
  }

  public async logout(domain?: LokalnieDomain): Promise<{
    cleared: boolean;
    storagePath: string;
    envSessionActive: boolean;
  }> {
    const envSessionActive = Boolean(this.getEnvSessionCookie());

    if (domain) {
      const cleared = await this.withSessionLock(domain, async () => {
        this.bumpSessionGeneration(domain);
        const removed = await this.storage.clearDomain(domain);
        await this.httpClient.getCookieJar().clear(domain);
        this.csrfTokens.delete(domain);
        this.verifiedUserIds.delete(domain);
        this.verifiedEnvCookies.delete(domain);
        await this.recordFileMtime(domain);
        return removed;
      });
      return { cleared, storagePath: this.storage.getFilePath(), envSessionActive };
    }

    const cleared = await this.withSessionLock(DEFAULT_DOMAIN, async () => {
      for (const d of SUPPORTED_DOMAINS) {
        this.bumpSessionGeneration(d);
      }
      await this.storage.clearAll();
      await this.httpClient.getCookieJar().clear();
      this.csrfTokens.clear();
      this.verifiedUserIds.clear();
      this.verifiedEnvCookies.clear();
      this.loadedFileMtimeMs.clear();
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
        return Boolean(parsed.cookies._ui_key);
      } catch {
        return false;
      }
    }

    const stored = await this.storage.getSession(domain);
    return Boolean(
      stored && stored.cookies._ui_key && stored.userId && stored.expiresAt > Date.now()
    );
  }

  private async attemptSessionRefresh(
    domain: LokalnieDomain,
    reason: SessionRefreshReason
  ): Promise<{ userId?: string; csrfToken?: string } | undefined> {
    const refresher = this.httpClient.getSessionRefreshProvider();
    if (!refresher) {
      return undefined;
    }

    const nowCheck = Date.now();
    const currentAutoRefresh = await this.storage.getAutoRefreshState(domain);
    if (currentAutoRefresh?.cooldownUntil && currentAutoRefresh.cooldownUntil > nowCheck) {
      const untilIso = new Date(currentAutoRefresh.cooldownUntil).toISOString();
      throw new LokalnieAuthError(
        `Session refresh for ${domain} is in cooldown until ${untilIso}. Fix credentials or wait before retrying.`
      );
    }

    const jar = this.httpClient.getCookieJar();
    const priorCookies = await jar.getCookiesSnapshot(domain);
    const priorUa = jar.getUserAgent(domain);
    const mtimeBefore = await this.storage.getFileMtimeMs();

    this.reloadingFromDisk.add(domain);
    try {
      const refreshed = await refresher.refreshSession({ domain, reason });
      const now = Date.now();

      if (refreshed !== undefined) {
        const rawCredential =
          typeof refreshed === 'string' ? refreshed.trim() : (refreshed.credential ?? '').trim();
        if (!rawCredential) {
          throw new LokalnieAuthError(
            `Session refresh provider returned an empty credential for ${domain}.`
          );
        }

        const parsed = parseCookieString(rawCredential);
        if (!parsed.cookies._ui_key) {
          throw new LokalnieAuthError(
            `Session refresh provider output for ${domain} did not contain an _ui_key cookie.`
          );
        }

        const providedUa =
          typeof refreshed === 'string' ? undefined : refreshed.userAgent?.trim() || undefined;
        const providedExpiresAtMs =
          typeof refreshed === 'string' ? undefined : refreshed.expiresAtMs;
        const effectiveUa = providedUa ?? parsed.userAgent ?? priorUa;

        this.bumpSessionGeneration(domain);
        await jar.setCookies(domain, parsed.cookies, true);
        jar.setUserAgent(domain, effectiveUa);

        const verified = await this.verifySessionRemote(domain);
        const mergedCookies = await jar.getCookiesSnapshot(domain);
        const expiresAt =
          providedExpiresAtMs !== undefined &&
          Number.isFinite(providedExpiresAtMs) &&
          providedExpiresAtMs > now
            ? providedExpiresAtMs
            : now + DEFAULT_SESSION_TTL_MS;

        const session: StoredSession = {
          domain,
          cookies: mergedCookies,
          csrfToken: verified.csrfToken,
          userId: verified.userId,
          allegroId: verified.allegroId,
          userAgent: effectiveUa,
          obtainedAt: now,
          verifiedAt: now,
          expiresAt,
        };

        await this.storage.saveSession(session);
        await this.storage.saveAutoRefreshState(domain, {
          lastAttemptAt: now,
          lastSuccessAt: now,
          requiresManualIntervention: false,
        });
        await this.recordFileMtime(domain);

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

        void this.alertNotifier
          .notify('refresh_recovered', domain, {
            message: `Allegro Lokalnie session for ${domain} was refreshed automatically (${reason}).`,
            expiresAt: new Date(expiresAt).toISOString(),
          })
          .catch(() => undefined);

        logger.info(`Automatically refreshed and verified session for ${domain} (${reason})`);
        return {
          userId: verified.userId,
          csrfToken: verified.csrfToken,
        };
      }

      // Push-style refresh: provider returned undefined after potentially writing auth.json directly
      const mtimeAfter = await this.storage.getFileMtimeMs();
      const storedAfter = await this.storage.getSession(domain);
      const cookieChangedOnDisk = Boolean(
        storedAfter?.cookies?._ui_key && storedAfter.cookies._ui_key !== priorCookies._ui_key
      );
      const diskUpdated =
        mtimeAfter !== undefined && (mtimeAfter !== mtimeBefore || cookieChangedOnDisk);

      if (
        diskUpdated &&
        storedAfter &&
        storedAfter.cookies._ui_key &&
        storedAfter.userId &&
        storedAfter.expiresAt > now
      ) {
        this.bumpSessionGeneration(domain);
        await jar.setCookies(domain, storedAfter.cookies, true);
        jar.setUserAgent(domain, storedAfter.userAgent ?? priorUa);

        const verified = await this.verifySessionRemote(domain);
        if (verified.csrfToken) {
          this.csrfTokens.set(domain, verified.csrfToken);
        } else if (storedAfter.csrfToken) {
          this.csrfTokens.set(domain, storedAfter.csrfToken);
        } else {
          this.csrfTokens.delete(domain);
        }
        if (verified.userId) {
          this.verifiedUserIds.set(domain, verified.userId);
        } else {
          this.verifiedUserIds.set(domain, storedAfter.userId);
        }

        await this.storage.saveAutoRefreshState(domain, {
          lastAttemptAt: now,
          lastSuccessAt: now,
          requiresManualIntervention: false,
        });
        await this.recordFileMtime(domain);

        void this.alertNotifier
          .notify('refresh_recovered', domain, {
            message: `Allegro Lokalnie session for ${domain} was refreshed from updated auth.json (${reason}).`,
            expiresAt: new Date(storedAfter.expiresAt).toISOString(),
          })
          .catch(() => undefined);

        logger.info(`Reloaded push-refreshed session from auth.json for ${domain} (${reason})`);
        return {
          userId: this.verifiedUserIds.get(domain),
          csrfToken: this.csrfTokens.get(domain),
        };
      }

      throw new LokalnieAuthError(
        `Session refresh provider for ${domain} (${reason}) returned no credentials and did not update auth.json.`
      );
    } catch (error) {
      this.bumpSessionGeneration(domain);
      await jar.setCookies(domain, priorCookies, true);
      jar.setUserAgent(domain, priorUa);

      const failNow = Date.now();
      const safeMessage = redactSensitiveText(
        error instanceof Error ? error.message : String(error)
      );

      await this.storage
        .saveAutoRefreshState(domain, {
          cooldownUntil: failNow + this.refreshCooldownMs,
          lastAttemptAt: failNow,
          lastError: safeMessage.slice(0, 500),
          requiresManualIntervention: true,
        })
        .catch(() => undefined);
      await this.recordFileMtime(domain).catch(() => undefined);

      void this.alertNotifier
        .notify('refresh_failed', domain, {
          message: `Session refresh failed for ${domain} (${reason}): ${safeMessage}`,
        })
        .catch(() => undefined);

      if (error instanceof LokalnieWafError) {
        throw error;
      }
      if (error instanceof LokalnieAuthError) {
        throw new LokalnieAuthError(safeMessage, { cause: error });
      }
      throw new LokalnieAuthError(
        `Automatic session refresh failed for ${domain} (${reason}): ${safeMessage}`,
        { cause: error }
      );
    } finally {
      this.reloadingFromDisk.delete(domain);
    }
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
        let parsed: ReturnType<typeof parseCookieString>;
        try {
          parsed = parseCookieString(envRaw);
        } catch (error) {
          throw new LokalnieAuthError(
            `Invalid LOKALNIE_SESSION_COOKIE for ${domain}: ${redactSensitiveText(
              error instanceof Error ? error.message : String(error)
            )}`,
            { cause: error }
          );
        }
        if (!parsed.cookies._ui_key) {
          throw new LokalnieAuthError(
            `LOKALNIE_SESSION_COOKIE for ${domain} does not contain an _ui_key cookie.`
          );
        }

        const envChanged = this.verifiedEnvCookies.get(domain) !== envRaw;
        if (envChanged || !this.verifiedUserIds.has(domain) || !this.csrfTokens.has(domain)) {
          const priorCookies = await jar.getCookiesSnapshot(domain);
          const priorUa = jar.getUserAgent(domain);
          this.reloadingFromDisk.add(domain);
          try {
            await jar.setCookies(domain, parsed.cookies, true);
            jar.setUserAgent(domain, parsed.userAgent);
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
          } catch (error) {
            await jar.setCookies(domain, priorCookies, true);
            jar.setUserAgent(domain, priorUa);
            this.verifiedEnvCookies.delete(domain);
            this.verifiedUserIds.delete(domain);
            this.csrfTokens.delete(domain);
            throw error;
          } finally {
            this.reloadingFromDisk.delete(domain);
          }
        }

        return {
          userId: this.verifiedUserIds.get(domain),
          csrfToken: this.csrfTokens.get(domain),
        };
      }

      // 2. Stored session on disk (reloaded automatically if auth.json changed on disk)
      const stored = await this.syncJarFromDiskIfChanged(domain);
      if (stored && stored.cookies._ui_key && stored.userId && stored.expiresAt > Date.now()) {
        this.maybeNotifyExpiryWarning(domain, stored);
        return {
          userId: stored.userId,
          csrfToken: this.csrfTokens.get(domain) ?? stored.csrfToken,
        };
      }

      // 3. Optional SessionRefreshProvider hook (single-flight + cooldown guarded)
      const refreshed = await this.attemptSessionRefresh(domain, stored ? 'expired' : 'missing');
      if (refreshed) {
        return refreshed;
      }

      throw new LokalnieAuthError(
        `Not authenticated for ${domain}. Run login_start and login_complete (or set LOKALNIE_SESSION_COOKIE).`
      );
    });
  }

  /**
   * Executes an authenticated operation with single-flight mid-flight session recovery
   * (at most 1 retry) when an auth error or HTTP 401 is encountered.
   */
  public async withAuthRetry<T>(
    domain: LokalnieDomain,
    operation: (session: { userId?: string; csrfToken?: string }) => Promise<T>,
    options: WithAuthRetryOptions = {}
  ): Promise<T> {
    const initialSession = await this.ensureAuthenticatedSession(domain);
    const cookieBeforeAttempt = await this.httpClient.getCookieJar().getCookie(domain, '_ui_key');

    try {
      return await operation(initialSession);
    } catch (error) {
      const isAuthFailure =
        error instanceof LokalnieAuthError ||
        (error instanceof LokalnieApiError && error.statusCode === 401);

      if (!isAuthFailure || options.allowRetryOnAuthFailure === false) {
        throw error;
      }

      const reason: SessionRefreshReason =
        error instanceof LokalnieApiError && error.statusCode === 401 ? 'unauthorized' : 'revoked';

      const recoveredSession = await this.withSessionLock(domain, async () => {
        if (!this.getEnvSessionCookie()) {
          await this.syncJarFromDiskIfChanged(domain);
        }
        const currentCookie = await this.httpClient.getCookieJar().getCookie(domain, '_ui_key');
        if (
          currentCookie &&
          cookieBeforeAttempt &&
          currentCookie !== cookieBeforeAttempt &&
          this.verifiedUserIds.has(domain)
        ) {
          return {
            userId: this.verifiedUserIds.get(domain),
            csrfToken: this.csrfTokens.get(domain),
          };
        }

        this.bumpSessionGeneration(domain);
        this.verifiedEnvCookies.delete(domain);
        this.csrfTokens.delete(domain);
        this.verifiedUserIds.delete(domain);

        void this.alertNotifier
          .notify('session_revoked', domain, {
            message: `Allegro Lokalnie session for ${domain} was rejected (${reason}).`,
          })
          .catch(() => undefined);

        if (this.getEnvSessionCookie()) {
          throw error instanceof LokalnieAuthError
            ? error
            : new LokalnieAuthError(
                `Authenticated request failed for ${domain} (HTTP 401). Update LOKALNIE_SESSION_COOKIE.`,
                { cause: error }
              );
        }

        const refreshed = await this.attemptSessionRefresh(domain, reason);
        if (!refreshed) {
          throw error instanceof LokalnieAuthError
            ? error
            : new LokalnieAuthError(
                `Session is no longer authenticated on ${domain} (HTTP 401). Re-authenticate with login_complete.`,
                { cause: error }
              );
        }
        return refreshed;
      });

      return await operation(recoveredSession);
    }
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
   * login redirects, automatically attempting single-flight session recovery once
   * if the server rejects or revokes the active session.
   */
  public async fetchAuthenticatedHtml(
    url: string,
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<string> {
    return this.withAuthRetry(domain, async () => {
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
    });
  }
}

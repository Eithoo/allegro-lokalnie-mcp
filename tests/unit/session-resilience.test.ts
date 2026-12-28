import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LokalnieAdapter } from '../../src/adapters/lokalnie.js';
import {
  createAlertSafeDnsLookup,
  DEFAULT_ALERT_TIMEOUT_MS,
  MAX_ALERT_TIMEOUT_MS,
  SessionAlertNotifier,
  validateAlertWebhookUrl,
} from '../../src/auth/alerts.js';
import { AuthManager, MAX_TIMER_MS, MIN_KEEPALIVE_INTERVAL_MS } from '../../src/auth/manager.js';
import {
  createDefaultRefreshProviderFromEnv,
  ExecFileSessionRefreshProvider,
  MAX_REFRESH_TIMEOUT_MS,
  parseRefreshCommandSpec,
  type ExecFileExecutor,
} from '../../src/auth/refresh-providers.js';
import { AuthStorage, DEFAULT_SESSION_TTL_MS } from '../../src/auth/storage.js';
import { AuctionsService } from '../../src/features/auctions.js';
import { FavoritesService } from '../../src/features/favorites.js';
import {
  LokalnieHttpClient,
  type HttpRequester,
  type SessionRefreshProvider,
} from '../../src/http/client.js';
import { LokalnieApiError, LokalnieAuthError, LokalnieError } from '../../src/http/errors.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

async function readFixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES_DIR, name), 'utf-8');
}

async function ensureDistinctMtime(filePath: string, previousMtimeMs: number | undefined): Promise<void> {
  if (previousMtimeMs === undefined) {
    return;
  }
  const stat = await fs.stat(filePath);
  if (stat.mtimeMs <= previousMtimeMs) {
    const bumpedSec = (previousMtimeMs + 2_000) / 1000;
    await fs.utimes(filePath, bumpedSec, bumpedSec);
  }
}

describe('Session Resilience — Passive Write-Back, mtime Reload, Single-Flight Recovery, Breakers, Alerts & Keep-Alive', () => {
  let tempDir: string;
  let authPath: string;
  const originalEnv = { ...process.env };
  const clients: LokalnieHttpClient[] = [];
  const managers: AuthManager[] = [];

  const createClient = (
    requester?: HttpRequester,
    extra: Record<string, unknown> = {}
  ): LokalnieHttpClient => {
    const client = new LokalnieHttpClient({
      requester,
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
      ...extra,
    });
    clients.push(client);
    return client;
  };

  const createManager = (
    httpClient: LokalnieHttpClient,
    storageOrOptions?: AuthStorage | ConstructorParameters<typeof AuthManager>[1]
  ): AuthManager => {
    const manager = new AuthManager(httpClient, storageOrOptions);
    managers.push(manager);
    return manager;
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalnie-resilience-'));
    authPath = path.join(tempDir, 'auth.json');
    delete process.env.LOKALNIE_SESSION_COOKIE;
    delete process.env.LOKALNIE_AUTH_PATH;
    delete process.env.LOKALNIE_AUTH_REFRESH_CMD;
    delete process.env.LOKALNIE_AUTH_REFRESH_TIMEOUT_MS;
    delete process.env.LOKALNIE_AUTH_REFRESH_COOLDOWN_MS;
    delete process.env.LOKALNIE_ALERT_WEBHOOK_URL;
    delete process.env.LOKALNIE_EXPIRY_ALERT_HOURS;
    delete process.env.LOKALNIE_KEEPALIVE_INTERVAL_MS;
    delete process.env.LOKALNIE_ALLOW_LIVE_BIDDING;
    delete process.env.LOKALNIE_MAX_BID_PLN;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    while (managers.length > 0) {
      managers.pop()?.stopKeepAlive();
    }
    while (clients.length > 0) {
      clients.pop()?.destroy();
    }
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  describe('1. Passive Set-Cookie Write-Back', () => {
    it('does not persist anonymous Set-Cookie headers (_ui_key, _cmuid, wdctx) into auth.json', async () => {
      const anonHtml = await readFixture('oferty-gpus-auctions.html');
      const requester = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {
          'set-cookie': [
            '_ui_key=SFMyNTY.anonymous.cookie; Path=/; HttpOnly',
            '_cmuid=anon-cmuid-1; Path=/',
            'wdctx=anon-wdctx-1; Path=/',
          ],
        },
        body: anonHtml,
      });

      const http = createClient(requester);
      const storage = new AuthStorage(authPath);
      const manager = createManager(http, storage);

      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferty',
        method: 'GET',
        domain: 'allegrolokalnie.pl',
      });

      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'SFMyNTY.anonymous.cookie'
      );
      expect(await storage.getSession('allegrolokalnie.pl')).toBeUndefined();
      expect(await manager.isAuthenticatedHint('allegrolokalnie.pl')).toBe(false);
      await expect(fs.stat(authPath)).rejects.toThrow();
    });

    it('writes rotated wdctx and _cmuid to auth.json and updates verifiedAt while preserving original expiresAt', async () => {
      const authedHtml = await readFixture('konto-obserwowane.html');
      const requester = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {
          'set-cookie': [
            'wdctx=wdctx_rotated_v2; Path=/',
            '_cmuid=cmuid_rotated_v2; Path=/',
          ],
        },
        body: authedHtml,
      });

      const http = createClient(requester);
      const storage = new AuthStorage(authPath);
      const now = Date.now();
      const originalObtainedAt = now - 120_000;
      const originalVerifiedAt = now - 120_000;
      const originalExpiresAt = now + 10 * 24 * 60 * 60 * 1000;

      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: {
          _ui_key: 'SFMyNTY.steady.token',
          _cmuid: 'cmuid_v1',
          wdctx: 'wdctx_v1',
        },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: originalObtainedAt,
        verifiedAt: originalVerifiedAt,
        expiresAt: originalExpiresAt,
      });

      const manager = createManager(http, storage);
      await manager.ensureAuthenticatedSession('allegrolokalnie.pl');

      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferty',
        method: 'GET',
        domain: 'allegrolokalnie.pl',
      });

      const updated = await storage.getSession('allegrolokalnie.pl');
      expect(updated).toBeDefined();
      expect(updated?.cookies._ui_key).toBe('SFMyNTY.steady.token');
      expect(updated?.cookies.wdctx).toBe('wdctx_rotated_v2');
      expect(updated?.cookies._cmuid).toBe('cmuid_rotated_v2');
      expect(updated?.verifiedAt).toBeGreaterThan(originalVerifiedAt);
      expect(updated?.expiresAt).toBe(originalExpiresAt);

      // Re-applying identical cookie values is a no-op
      const noOpResult = await storage.updateSessionCookies('allegrolokalnie.pl', {
        _ui_key: 'SFMyNTY.steady.token',
        _cmuid: 'cmuid_rotated_v2',
        wdctx: 'wdctx_rotated_v2',
      });
      expect(noOpResult).toEqual({ updated: false, uiKeyRotated: false });
    });

    it('slides expiresAt forward by ~30 days (uiKeyRotated: true) when authenticated GET receives a new _ui_key', async () => {
      const authedHtml = await readFixture('konto-obserwowane.html');
      const requester = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {
          'set-cookie': ['_ui_key=SFMyNTY.rotated.new_key; Path=/; HttpOnly'],
        },
        body: authedHtml,
      });

      const http = createClient(requester);
      const storage = new AuthStorage(authPath);
      const now = Date.now();
      const originalExpiresAt = now + 5 * 24 * 60 * 60 * 1000;

      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: {
          _ui_key: 'SFMyNTY.initial.key',
          wdctx: 'wdctx_v1',
        },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: now - 60_000,
        verifiedAt: now - 60_000,
        expiresAt: originalExpiresAt,
      });

      const manager = createManager(http, storage);
      await manager.ensureAuthenticatedSession('allegrolokalnie.pl');

      const beforeRequest = Date.now();
      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferty',
        method: 'GET',
        domain: 'allegrolokalnie.pl',
      });
      const afterRequest = Date.now();

      const updated = await storage.getSession('allegrolokalnie.pl');
      expect(updated?.cookies._ui_key).toBe('SFMyNTY.rotated.new_key');
      expect(updated?.expiresAt).toBeGreaterThan(originalExpiresAt);
      expect(updated?.expiresAt).toBeGreaterThanOrEqual(beforeRequest + DEFAULT_SESSION_TTL_MS - 1_000);
      expect(updated?.expiresAt).toBeLessThanOrEqual(afterRequest + DEFAULT_SESSION_TTL_MS + 1_000);

      // Direct AuthStorage check confirms uiKeyRotated flag
      const directResult = await storage.updateSessionCookies('allegrolokalnie.pl', {
        _ui_key: 'SFMyNTY.rotated.third_key',
      });
      expect(directResult).toEqual({ updated: true, uiKeyRotated: true });
    });

    it('keeps original _ui_key and expiresAt untouched on anonymous 200 HTML, HTTP 302 -> /logowanie, and HTTP 401 responses', async () => {
      const anonHtml = await readFixture('oferty-gpus-auctions.html');
      const now = Date.now();
      const originalExpiresAt = now + 7 * 24 * 60 * 60 * 1000;
      const originalUiKey = 'SFMyNTY.original.trusted_key';

      const requester = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {
            'set-cookie': ['_ui_key=ANON_EVIL; Path=/; HttpOnly', 'wdctx=ANON_WDCTX; Path=/'],
          },
          body: anonHtml,
        })
        .mockResolvedValueOnce({
          statusCode: 302,
          headers: {
            location: 'https://allegrolokalnie.pl/logowanie',
            'set-cookie': ['_ui_key=ANON_EVIL; Path=/; HttpOnly'],
          },
          body: '',
        })
        .mockResolvedValueOnce({
          statusCode: 401,
          headers: {
            'set-cookie': ['_ui_key=ANON_EVIL; Path=/; HttpOnly'],
          },
          body: 'Unauthorized',
        });

      const http = createClient(requester);
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: {
          _ui_key: originalUiKey,
          wdctx: 'wdctx_original',
        },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: now - 60_000,
        verifiedAt: now - 60_000,
        expiresAt: originalExpiresAt,
      });

      const manager = createManager(http, storage);
      await manager.ensureAuthenticatedSession('allegrolokalnie.pl');

      // 1. HTTP 200 with anonymous current_user: {} HTML + Set-Cookie: _ui_key=ANON_EVIL
      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferty',
        method: 'GET',
        domain: 'allegrolokalnie.pl',
      });
      let persisted = await storage.getSession('allegrolokalnie.pl');
      expect(persisted?.cookies._ui_key).toBe(originalUiKey);
      expect(persisted?.cookies.wdctx).toBe('wdctx_original');
      expect(persisted?.expiresAt).toBe(originalExpiresAt);

      // Re-hydrate authenticated user tracking before testing 302 / 401
      await manager.ensureAuthenticatedSession('allegrolokalnie.pl');

      // 2. HTTP 302 -> /logowanie with Set-Cookie: _ui_key=ANON_EVIL
      const redirectRes = await http.requestText({
        url: 'https://allegrolokalnie.pl/konto/oferty/obserwowane',
        method: 'GET',
        domain: 'allegrolokalnie.pl',
        followRedirect: false,
        allowRedirectResponse: true,
      });
      expect(redirectRes.statusCode).toBe(302);
      persisted = await storage.getSession('allegrolokalnie.pl');
      expect(persisted?.cookies._ui_key).toBe(originalUiKey);
      expect(persisted?.expiresAt).toBe(originalExpiresAt);

      // 3. HTTP 401 with Set-Cookie: _ui_key=ANON_EVIL
      await expect(
        http.requestText({
          url: 'https://allegrolokalnie.pl/mobile_api',
          method: 'POST',
          domain: 'allegrolokalnie.pl',
          json: { query: 'test' },
        })
      ).rejects.toThrow(LokalnieApiError);
      persisted = await storage.getSession('allegrolokalnie.pl');
      expect(persisted?.cookies._ui_key).toBe(originalUiKey);
      expect(persisted?.expiresAt).toBe(originalExpiresAt);
    });

    it('does not overwrite _ui_key or extend expiresAt on JSON API 200 OK responses while allowing wdctx rotation', async () => {
      const now = Date.now();
      const originalExpiresAt = now + 5 * 24 * 60 * 60 * 1000;
      const originalUiKey = 'SFMyNTY.original.json_isolation_key';

      const requester = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {
          'content-type': 'application/json',
          'set-cookie': ['_ui_key=JSON_NEW; Path=/; HttpOnly', 'wdctx=WDCTX_NEW; Path=/'],
        },
        body: JSON.stringify({ data: { ok: true } }),
      });

      const http = createClient(requester);
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: {
          _ui_key: originalUiKey,
          wdctx: 'wdctx_v1',
        },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: now - 60_000,
        verifiedAt: now - 60_000,
        expiresAt: originalExpiresAt,
      });

      const manager = createManager(http, storage);
      await manager.ensureAuthenticatedSession('allegrolokalnie.pl');

      await http.requestText({
        url: 'https://allegrolokalnie.pl/mobile_api',
        method: 'POST',
        domain: 'allegrolokalnie.pl',
        json: { query: '{ viewer { id } }' },
      });

      const updated = await storage.getSession('allegrolokalnie.pl');
      expect(updated?.cookies.wdctx).toBe('WDCTX_NEW');
      expect(updated?.cookies._ui_key).toBe(originalUiKey);
      expect(updated?.expiresAt).toBe(originalExpiresAt);
    });
  });

  describe('2. Live auth.json mtime Reload', () => {
    it('immediately loads externally overwritten auth.json without server restart', async () => {
      const http = createClient(vi.fn<HttpRequester>());
      const storage1 = new AuthStorage(authPath);
      const storage2 = new AuthStorage(authPath);

      await storage1.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.old_disk_cookie', wdctx: 'w_old' },
        csrfToken: 'old_csrf',
        userId: 'user-old',
        obtainedAt: Date.now() - 60_000,
        expiresAt: Date.now() + 600_000,
      });

      const manager = createManager(http, storage1);
      const initial = await manager.ensureAuthenticatedSession('allegrolokalnie.pl');
      expect(initial.userId).toBe('user-old');
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'SFMyNTY.old_disk_cookie'
      );

      const mtimeBefore = await storage1.getFileMtimeMs();
      await storage2.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.fresh_external_cookie', wdctx: 'w_new' },
        csrfToken: 'fresh_csrf',
        userId: 'user-new',
        obtainedAt: Date.now(),
        expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
      });
      await ensureDistinctMtime(authPath, mtimeBefore);

      const reloaded = await manager.ensureAuthenticatedSession('allegrolokalnie.pl');
      expect(reloaded.userId).toBe('user-new');
      expect(reloaded.csrfToken).toBe('fresh_csrf');
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'SFMyNTY.fresh_external_cookie'
      );

      const status = await manager.getAuthStatus('allegrolokalnie.pl');
      expect(status.authenticated).toBe(true);
      expect(status.userId).toBe('user-new');
      expect(status.isExpired).toBe(false);
    });

    it('recovers cleanly when an expired session is overwritten externally via a second AuthStorage', async () => {
      const http = createClient(vi.fn<HttpRequester>());
      const storage1 = new AuthStorage(authPath);
      const storage2 = new AuthStorage(authPath);

      await storage1.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.expired_cookie' },
        userId: 'user-expired',
        obtainedAt: Date.now() - 100_000,
        expiresAt: Date.now() - 10_000,
      });

      const manager = createManager(http, storage1);
      const expiredStatus = await manager.getAuthStatus('allegrolokalnie.pl');
      expect(expiredStatus.authenticated).toBe(false);
      expect(expiredStatus.isExpired).toBe(true);
      await expect(manager.ensureAuthenticatedSession('allegrolokalnie.pl')).rejects.toThrow(
        LokalnieAuthError
      );

      const mtimeBefore = await storage1.getFileMtimeMs();
      await storage2.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.pushed_fresh_cookie' },
        userId: 'user-pushed',
        csrfToken: 'pushed_csrf',
        obtainedAt: Date.now(),
        expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
      });
      await ensureDistinctMtime(authPath, mtimeBefore);

      const recoveredStatus = await manager.getAuthStatus('allegrolokalnie.pl');
      expect(recoveredStatus.authenticated).toBe(true);
      expect(recoveredStatus.userId).toBe('user-pushed');

      const hydrated = await manager.ensureAuthenticatedSession('allegrolokalnie.pl');
      expect(hydrated.userId).toBe('user-pushed');
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'SFMyNTY.pushed_fresh_cookie'
      );
    });
  });

  describe('3. Single-Flight Mid-Flight Recovery & place_bid Safety', () => {
    it('fetchAuthenticatedHtml recovers once from HTTP 302 -> /logowanie via SessionRefreshProvider', async () => {
      const authedHtml = await readFixture('konto-obserwowane.html');
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.revoked_cookie' },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: Date.now() - 10_000,
        expiresAt: Date.now() + 600_000,
      });

      const requester = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 302,
          headers: { location: 'https://allegrolokalnie.pl/logowanie' },
          body: '',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: authedHtml,
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: authedHtml,
        });

      const refreshProvider: SessionRefreshProvider = {
        refreshSession: vi.fn(async () => '_ui_key=SFMyNTY.refreshed_after_302; wdctx=w2'),
      };

      const http = createClient(requester, { sessionRefreshProvider: refreshProvider });
      const manager = createManager(http, storage);

      const html = await manager.fetchAuthenticatedHtml(
        'https://allegrolokalnie.pl/konto/oferty/obserwowane',
        'allegrolokalnie.pl'
      );

      expect(html).toBe(authedHtml);
      expect(refreshProvider.refreshSession).toHaveBeenCalledTimes(1);
      expect(refreshProvider.refreshSession).toHaveBeenCalledWith({
        domain: 'allegrolokalnie.pl',
        reason: 'revoked',
      });
      // Initial failed 302 + verifySessionRemote + 1 retry
      expect(requester).toHaveBeenCalledTimes(3);
      const persisted = await storage.getSession('allegrolokalnie.pl');
      expect(persisted?.cookies._ui_key).toBe('SFMyNTY.refreshed_after_302');
    });

    it('fetchAuthenticatedHtml recovers once from anonymous current_user: {} HTML via SessionRefreshProvider', async () => {
      const anonHtml = await readFixture('oferty-gpus-auctions.html');
      const authedHtml = await readFixture('konto-obserwowane.html');
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.revoked_anon' },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: Date.now() - 10_000,
        expiresAt: Date.now() + 600_000,
      });

      const requester = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: anonHtml,
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: authedHtml,
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: authedHtml,
        });

      const refreshProvider: SessionRefreshProvider = {
        refreshSession: vi.fn(async () => '_ui_key=SFMyNTY.refreshed_from_anon'),
      };

      const http = createClient(requester, { sessionRefreshProvider: refreshProvider });
      const manager = createManager(http, storage);

      const html = await manager.fetchAuthenticatedHtml(
        'https://allegrolokalnie.pl/konto/oferty/obserwowane',
        'allegrolokalnie.pl'
      );

      expect(html).toBe(authedHtml);
      expect(refreshProvider.refreshSession).toHaveBeenCalledTimes(1);
      expect(requester).toHaveBeenCalledTimes(3);
    });

    it('deduplicates concurrent mid-flight 401 recoveries via single-flight lock', async () => {
      const authedHtml = await readFixture('konto-obserwowane.html');
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.stale_concurrent' },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: Date.now() - 10_000,
        expiresAt: Date.now() + 600_000,
      });

      const requester = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {},
        body: authedHtml,
      });
      const refreshProvider: SessionRefreshProvider = {
        refreshSession: vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return '_ui_key=SFMyNTY.singleflight_recovered';
        }),
      };

      const http = createClient(requester, { sessionRefreshProvider: refreshProvider });
      const manager = createManager(http, storage);

      const makeOp = (label: string) => async () => {
        const cookie = await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key');
        if (cookie === 'SFMyNTY.stale_concurrent') {
          throw new LokalnieApiError('Unauthorized', 401, 'https://allegrolokalnie.pl/mobile_api');
        }
        return `${label}:${cookie}`;
      };

      const [r1, r2] = await Promise.all([
        manager.withAuthRetry('allegrolokalnie.pl', makeOp('op1')),
        manager.withAuthRetry('allegrolokalnie.pl', makeOp('op2')),
      ]);

      expect(r1).toBe('op1:SFMyNTY.singleflight_recovered');
      expect(r2).toBe('op2:SFMyNTY.singleflight_recovered');
      expect(refreshProvider.refreshSession).toHaveBeenCalledTimes(1);
    });

    it('FavoritesService.addFavorite recovers from HTTP 401 on /mobile_api with fresh CSRF token', async () => {
      const baseAuthedHtml = await readFixture('konto-obserwowane.html');
      const refreshedHtml = baseAuthedHtml.replace('REDACTED_CSRF_TOKEN', 'FRESH_CSRF_TOKEN');
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.stale_fav' },
        csrfToken: 'OLD_CSRF_TOKEN',
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: Date.now() - 10_000,
        expiresAt: Date.now() + 600_000,
      });

      const seenCsrfHeaders: Array<string | undefined> = [];
      let mobileApiAttempts = 0;

      const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('/konto/oferty/obserwowane')) {
          return { statusCode: 200, headers: {}, body: refreshedHtml };
        }
        if (url.includes('/mobile_api')) {
          mobileApiAttempts += 1;
          const headers = (opts.headers ?? {}) as Record<string, string>;
          seenCsrfHeaders.push(headers['X-CSRF-Token']);
          if (mobileApiAttempts === 1) {
            return { statusCode: 401, headers: {}, body: 'Unauthorized' };
          }
          return {
            statusCode: 200,
            headers: {},
            body: JSON.stringify({ data: { setFollowing: { state: true } } }),
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const refreshProvider: SessionRefreshProvider = {
        refreshSession: vi.fn(async () => '_ui_key=SFMyNTY.recovered_fav'),
      };

      const http = createClient(requester, { sessionRefreshProvider: refreshProvider });
      const manager = createManager(http, storage);
      const adapter = new LokalnieAdapter({ httpClient: http, authManager: manager });
      const favorites = new FavoritesService({ adapter, httpClient: http, authManager: manager });

      const result = await favorites.addFavorite(
        '00000000-0000-0000-0000-000000000501',
        'allegrolokalnie.pl'
      );

      expect(result).toEqual({
        platform: 'allegro_lokalnie',
        domain: 'allegrolokalnie.pl',
        listingId: '00000000-0000-0000-0000-000000000501',
        favorited: true,
      });
      expect(refreshProvider.refreshSession).toHaveBeenCalledTimes(1);
      expect(refreshProvider.refreshSession).toHaveBeenCalledWith({
        domain: 'allegrolokalnie.pl',
        reason: 'revoked',
      });
      expect(seenCsrfHeaders).toEqual(['OLD_CSRF_TOKEN', 'FRESH_CSRF_TOKEN']);
    });

    it('placeBid recovers pre-flight expiry before PUT, and NEVER retries live PUT on 401 or 500 failure', async () => {
      process.env.LOKALNIE_ALLOW_LIVE_BIDDING = 'true';
      const authedOffer = await readFixture('oferta-auction-authed.html');
      const biddingApiJson = await readFixture('api-bidding-active.json');
      const kontoObs = await readFixture('konto-obserwowane.html');

      const parsedBidding = JSON.parse(biddingApiJson) as Record<string, unknown>;
      parsedBidding.leader_id = 'other-leader-uuid';
      const outbidJson = JSON.stringify(parsedBidding);

      // 3a. Pre-flight expired session recovers cleanly BEFORE PUT
      const storage1 = new AuthStorage(path.join(tempDir, 'auth-bid-1.json'));
      await storage1.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.expired_preflight' },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: Date.now() - 100_000,
        expiresAt: Date.now() - 5_000,
      });

      let putCalls1 = 0;
      const requester1 = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('/konto/oferty/obserwowane')) {
          return { statusCode: 200, headers: {}, body: kontoObs };
        }
        if (url.includes('/oferta/')) {
          return { statusCode: 200, headers: {}, body: authedOffer };
        }
        if (url.includes('/api/offers/biddings/')) {
          if (opts.method === 'PUT') {
            putCalls1 += 1;
            return { statusCode: 200, headers: {}, body: JSON.stringify({ ok: true }) };
          }
          return { statusCode: 200, headers: {}, body: outbidJson };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const refreshProvider1: SessionRefreshProvider = {
        refreshSession: vi.fn(async () => '_ui_key=SFMyNTY.fresh_for_bid'),
      };
      const http1 = createClient(requester1, { sessionRefreshProvider: refreshProvider1 });
      const manager1 = createManager(http1, storage1);
      const adapter1 = new LokalnieAdapter({ httpClient: http1, authManager: manager1 });
      const auctions1 = new AuctionsService({
        adapter: adapter1,
        httpClient: http1,
        authManager: manager1,
        now: () => Date.parse('2026-11-29T14:00:00Z'),
      });

      const placed = await auctions1.placeBid({
        listingId: 'kart-graf-sapphire',
        maxPriceLimitPln: 50,
        dryRun: false,
      });
      expect(placed.placed).toBe(true);
      expect(putCalls1).toBe(1);
      expect(refreshProvider1.refreshSession).toHaveBeenCalledTimes(1);
      expect(refreshProvider1.refreshSession).toHaveBeenCalledWith({
        domain: 'allegrolokalnie.pl',
        reason: 'expired',
      });

      // 3b & 3c. Live PUT failing with 401 or 500 MUST NOT retry or emit a second PUT
      for (const failStatus of [401, 500] as const) {
        const storageFail = new AuthStorage(path.join(tempDir, `auth-bid-${failStatus}.json`));
        await storageFail.saveSession({
          domain: 'allegrolokalnie.pl',
          cookies: { _ui_key: 'SFMyNTY.valid_before_put' },
          csrfToken: 'CSRF_TOK',
          userId: '00000000-0000-0000-0000-000000000001',
          obtainedAt: Date.now() - 10_000,
          expiresAt: Date.now() + 600_000,
        });

        let putCallsFail = 0;
        const requesterFail = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
          const url = String(opts.url);
          if (url.includes('/oferta/')) {
            return { statusCode: 200, headers: {}, body: authedOffer };
          }
          if (url.includes('/api/offers/biddings/')) {
            if (opts.method === 'PUT') {
              putCallsFail += 1;
              return { statusCode: failStatus, headers: {}, body: `Failure ${failStatus}` };
            }
            return { statusCode: 200, headers: {}, body: outbidJson };
          }
          throw new Error(`Unexpected URL: ${url}`);
        });

        const refreshProviderFail: SessionRefreshProvider = {
          refreshSession: vi.fn(async () => '_ui_key=SFMyNTY.should_not_run'),
        };
        const httpFail = createClient(requesterFail, {
          sessionRefreshProvider: refreshProviderFail,
        });
        const managerFail = createManager(httpFail, storageFail);
        const adapterFail = new LokalnieAdapter({ httpClient: httpFail, authManager: managerFail });
        const auctionsFail = new AuctionsService({
          adapter: adapterFail,
          httpClient: httpFail,
          authManager: managerFail,
          now: () => Date.parse('2026-11-29T14:00:00Z'),
        });

        await expect(
          auctionsFail.placeBid({
            listingId: 'kart-graf-sapphire',
            maxPriceLimitPln: 50,
            dryRun: false,
          })
        ).rejects.toThrow(LokalnieApiError);

        expect(putCallsFail).toBe(1);
        expect(refreshProviderFail.refreshSession).not.toHaveBeenCalled();
      }
    });
  });

  describe('4. Persisted 30-Min Cooldown Breaker & Recovery Reset', () => {
    it('persists cooldownUntil, redacted lastError, and requiresManualIntervention across AuthManager instances and clears on completeLogin', async () => {
      const authedHtml = await readFixture('konto-obserwowane.html');
      const webhookFetcher = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), { status: 200 })
      );
      const alertNotifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/alerts?token=secret_query',
        minIntervalMs: 0,
        fetcher: webhookFetcher,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });

      const refreshProvider: SessionRefreshProvider = {
        refreshSession: vi.fn(async () => {
          throw new Error('Upstream rejected _ui_key=SFMyNTY.very_secret_cookie_value');
        }),
      };

      const storage = new AuthStorage(authPath);
      const http1 = createClient(vi.fn<HttpRequester>(), { sessionRefreshProvider: refreshProvider });
      const manager1 = createManager(http1, { storage, alertNotifier });

      // 1. First failure triggers refreshProvider, persists cooldown, and sends refresh_failed alert
      await expect(manager1.ensureAuthenticatedSession('allegrolokalnie.pl')).rejects.toThrow(
        LokalnieAuthError
      );
      expect(refreshProvider.refreshSession).toHaveBeenCalledTimes(1);

      const persistedState = await storage.getAutoRefreshState('allegrolokalnie.pl');
      expect(persistedState).toBeDefined();
      expect(persistedState?.cooldownUntil).toBeGreaterThan(Date.now() + 25 * 60_000);
      expect(persistedState?.requiresManualIntervention).toBe(true);
      expect(persistedState?.lastError).toBeDefined();
      expect(persistedState?.lastError).not.toContain('very_secret_cookie_value');
      expect(persistedState?.lastError).toContain('_ui_key=***');

      await vi.waitFor(() => {
        expect(webhookFetcher).toHaveBeenCalledTimes(1);
      });
      const failedPayload = JSON.parse(
        String(webhookFetcher.mock.calls[0]?.[1]?.body)
      ) as Record<string, unknown>;
      expect(failedPayload.event).toBe('refresh_failed');
      expect(String(failedPayload.message)).not.toContain('very_secret_cookie_value');

      // 2. Subsequent attempt on same manager AND brand-new manager reading same auth.json skip provider during cooldown
      await expect(manager1.ensureAuthenticatedSession('allegrolokalnie.pl')).rejects.toThrow(
        /cooldown/i
      );

      const http2 = createClient(
        vi.fn<HttpRequester>().mockResolvedValue({
          statusCode: 200,
          headers: {},
          body: authedHtml,
        }),
        { sessionRefreshProvider: refreshProvider }
      );
      const manager2 = createManager(http2, { storage, alertNotifier });

      await expect(manager2.ensureAuthenticatedSession('allegrolokalnie.pl')).rejects.toThrow(
        /cooldown/i
      );
      expect(refreshProvider.refreshSession).toHaveBeenCalledTimes(1);

      const statusDuringCooldown = await manager2.getAuthStatus('allegrolokalnie.pl');
      expect(statusDuringCooldown.autoRefresh?.cooldownActive).toBe(true);
      expect(statusDuringCooldown.autoRefresh?.requiresManualIntervention).toBe(true);

      // 3. Manual completeLogin clears persisted cooldown and fires refresh_recovered
      const loginResult = await manager2.completeLogin(
        '_ui_key=SFMyNTY.manual_recovered_cookie; wdctx=w_ok',
        'allegrolokalnie.pl'
      );
      expect(loginResult.authenticated).toBe(true);
      expect(await storage.getAutoRefreshState('allegrolokalnie.pl')).toBeUndefined();

      const statusAfterRecovery = await manager2.getAuthStatus('allegrolokalnie.pl');
      expect(statusAfterRecovery.autoRefresh?.cooldownActive).toBe(false);
      expect(statusAfterRecovery.autoRefresh?.requiresManualIntervention).toBeUndefined();

      await vi.waitFor(() => {
        expect(webhookFetcher).toHaveBeenCalledTimes(2);
      });
      const recoveredPayload = JSON.parse(
        String(webhookFetcher.mock.calls[1]?.[1]?.body)
      ) as Record<string, unknown>;
      expect(recoveredPayload.event).toBe('refresh_recovered');
    });
  });

  describe('5. SSRF-Safe Webhook Alerts (SessionAlertNotifier)', () => {
    it('allows https:// and loopback http:// URLs and strips query/hash in getMaskedWebhookUrl()', () => {
      expect(validateAlertWebhookUrl('https://hooks.example.com/notify?token=abc#frag').hostname).toBe(
        'hooks.example.com'
      );
      expect(validateAlertWebhookUrl('http://127.0.0.1:8080/hook').hostname).toBe('127.0.0.1');
      expect(validateAlertWebhookUrl('http://localhost:3000/hook').hostname).toBe('localhost');
      expect(validateAlertWebhookUrl('http://[::1]:9090/hook').hostname).toBe('[::1]');

      const notifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/alerts/team?secret=xyz#hash',
      });
      expect(notifier.isEnabled()).toBe(true);
      expect(notifier.getMaskedWebhookUrl()).toBe('https://hooks.example.com/***');
      expect(notifier.getMaskedWebhookUrl()).not.toContain('/alerts/team');

      const rootNotifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/?secret=xyz',
      });
      expect(rootNotifier.getMaskedWebhookUrl()).toBe('https://hooks.example.com');
    });

    it('rejects public/LAN http://, file://, embedded credentials, and cloud metadata endpoints', async () => {
      const disallowedUrls = [
        'http://hooks.example.com/hook',
        'http://192.168.1.50/hook',
        'http://10.0.0.1/hook',
        'file:///etc/passwd',
        'https://user:pass@hooks.example.com/hook',
        'http://169.254.169.254/latest/meta-data',
        'https://169.254.169.254/hook',
        'https://metadata.google.internal/computeMetadata/v1',
        'https://sub.metadata.google.internal/hook',
        'https://[fd00:ec2::254]/hook',
        'https://[fe80::1]/hook',
        'http://[::ffff:169.254.169.254]/hook',
        'https://[::ffff:0.0.0.1]/hook',
        'https://[::169.254.169.254]/hook',
        'https://[::0.1.2.3]/hook',
        'https://[64:ff9b::169.254.169.254]/hook',
        'https://[64:ff9b::0.0.0.1]/hook',
        'https://[64:ff9b::93.184.216.34]/hook',
        'https://0.0.0.0/hook',
      ];

      for (const url of disallowedUrls) {
        expect(() => validateAlertWebhookUrl(url)).toThrow(LokalnieError);

        const fetcher = vi.fn<typeof fetch>();
        const notifier = new SessionAlertNotifier({ webhookUrl: url, fetcher });
        expect(notifier.isEnabled()).toBe(false);
        expect(notifier.getMaskedWebhookUrl()).toBeUndefined();
        expect(
          await notifier.notify('refresh_failed', 'allegrolokalnie.pl', { message: 'test' })
        ).toBe(false);
        expect(fetcher).not.toHaveBeenCalled();
      }
    });

    it('enforces minIntervalMs rate limiting per domain:event and resets cooldowns on refresh_recovered', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));

      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
        new Response('ok', { status: 200 })
      );
      const notifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/hook',
        minIntervalMs: 60_000,
        fetcher,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });

      expect(
        await notifier.notify('expiry_warning', 'allegrolokalnie.pl', { message: 'Expiring soon' })
      ).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);

      // Rate-limited within 60s for same domain:event
      vi.advanceTimersByTime(30_000);
      expect(
        await notifier.notify('expiry_warning', 'allegrolokalnie.pl', { message: 'Still expiring' })
      ).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);

      // Different event is not blocked
      expect(
        await notifier.notify('refresh_failed', 'allegrolokalnie.pl', { message: 'Failed' })
      ).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(2);

      // refresh_recovered resets cooldowns for expiry_warning / session_revoked / refresh_failed
      expect(
        await notifier.notify('refresh_recovered', 'allegrolokalnie.pl', { message: 'Recovered' })
      ).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(3);

      expect(
        await notifier.notify('expiry_warning', 'allegrolokalnie.pl', { message: 'Fresh window' })
      ).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(4);

      // After minIntervalMs elapses, same event sends again
      vi.advanceTimersByTime(60_001);
      expect(
        await notifier.notify('expiry_warning', 'allegrolokalnie.pl', { message: 'After interval' })
      ).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(5);
    });

    it('redacts sensitive tokens in payload and never throws on HTTP 500 or network failure', async () => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('Server Error', { status: 500 }))
        .mockRejectedValueOnce(new Error('ECONNREFUSED _ui_key=SFMyNTY.network_err_tok'))
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));

      const notifier = new SessionAlertNotifier({
        webhookUrl: 'http://127.0.0.1:9000/hook',
        minIntervalMs: 60_000,
        fetcher,
      });

      // HTTP 500 returns false without throwing and does not consume rate-limit slot
      expect(
        await notifier.notify('session_revoked', 'allegrolokalnie.pl', { message: 'fail 500' })
      ).toBe(false);
      // Network error returns false without throwing
      expect(
        await notifier.notify('session_revoked', 'allegrolokalnie.pl', { message: 'fail net' })
      ).toBe(false);
      // Subsequent 200 succeeds and redacts secrets from JSON payload
      const delivered = await notifier.notify('session_revoked', 'allegrolokalnie.pl', {
        message: 'Revoked _ui_key=SFMyNTY.secret_payload_tok; x-csrf-token=csrf_secret_123',
        remainingHours: 12.5,
        expiresAt: '2026-12-02T00:00:00.000Z',
      });
      expect(delivered).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(3);

      const sentBody = String(fetcher.mock.calls[2]?.[1]?.body);
      expect(sentBody).not.toContain('secret_payload_tok');
      expect(sentBody).not.toContain('csrf_secret_123');
      const parsed = JSON.parse(sentBody) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        service: 'allegro-lokalnie-mcp',
        event: 'session_revoked',
        domain: 'allegrolokalnie.pl',
        remainingHours: 12.5,
        expiresAt: '2026-12-02T00:00:00.000Z',
      });
      expect(String(parsed.message)).toContain('_ui_key=***');
    });

    it('blocks 302 redirect responses with redirect: manual and returns false without following', async () => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data' },
        })
      );
      const notifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/alert',
        minIntervalMs: 0,
        fetcher,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });

      const result = await notifier.notify('session_revoked', 'allegrolokalnie.pl', {
        message: 'redirect test',
      });
      expect(result).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({
          redirect: 'manual',
        })
      );
    });

    it('aborts and returns false without calling fetcher when dnsLookup resolves a public hostname to 169.254.169.254', async () => {
      const fetcher = vi.fn<typeof fetch>();
      const dnsLookup = vi.fn(async () => [{ address: '169.254.169.254', family: 4 }]);
      const notifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/alert',
        minIntervalMs: 0,
        fetcher,
        dnsLookup,
      });

      const result = await notifier.notify('session_revoked', 'allegrolokalnie.pl', {
        message: 'ssrf dns test',
      });
      expect(result).toBe(false);
      expect(dnsLookup).toHaveBeenCalledWith('hooks.example.com');
      expect(fetcher).not.toHaveBeenCalled();
    });

    it('strips webhook query parameters from logger.warn stderr output on network errors', async () => {
      process.env.LOKALNIE_LOG_LEVEL = 'warn';
      const stderrChunks: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write);

      const fetcher = vi
        .fn<typeof fetch>()
        .mockRejectedValue(
          new Error(
            'request to https://hooks.example.com/alert?token=secret-webhook-key failed, reason: ECONNREFUSED'
          )
        );
      const notifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/alert?token=secret-webhook-key',
        minIntervalMs: 0,
        fetcher,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });

      const result = await notifier.notify('refresh_failed', 'allegrolokalnie.pl', {
        message: 'network error test',
      });
      expect(result).toBe(false);

      const badNotifier = new SessionAlertNotifier({
        webhookUrl: 'http://discord.com/api/webhooks/123456/SECRET_DISCORD_TOKEN?wait=true',
      });
      expect(badNotifier.isEnabled()).toBe(false);

      const stderrOutput = stderrChunks.join('');
      expect(stderrOutput).toContain('Failed to deliver session alert webhook');
      expect(stderrOutput).toContain('https://hooks.example.com/***');
      expect(stderrOutput).not.toContain('/alert');
      expect(stderrOutput).not.toContain('secret-webhook-key');
      expect(stderrOutput).not.toContain('SECRET_DISCORD_TOKEN');
    });

    it('validates resolved IPs at socket lookup time via createAlertSafeDnsLookup (including IPv4-compat, NAT64 & timeout)', async () => {
      const safeLookup = createAlertSafeDnsLookup(async (host) => {
        if (host === 'rebind-meta.example') {
          return [
            { address: '93.184.216.34', family: 4 },
            { address: '169.254.169.254', family: 4 },
          ];
        }
        if (host === 'unspec.example') {
          return [{ address: '0.0.0.0', family: 4 }];
        }
        if (host === 'v6-linklocal.example') {
          return [{ address: 'fe80::1', family: 6 }];
        }
        if (host === 'v6-compat.example') {
          return [{ address: '::169.254.169.254', family: 6 }];
        }
        if (host === 'nat64.example') {
          return [{ address: '64:ff9b::169.254.169.254', family: 6 }];
        }
        if (host === 'empty.example') {
          return [];
        }
        return [{ address: '192.168.1.20', family: 4 }];
      });

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('rebind-meta.example', { all: false }, (err, addr) =>
            err ? reject(err) : resolve(addr)
          );
        })
      ).rejects.toThrow(/Disallowed resolved IPv4/);

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('unspec.example', {}, (err, addr) => (err ? reject(err) : resolve(addr)));
        })
      ).rejects.toThrow(/Disallowed resolved IPv4/);

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('v6-linklocal.example', { all: true }, (err, addrs) =>
            err ? reject(err) : resolve(addrs)
          );
        })
      ).rejects.toThrow(/Disallowed resolved IPv6/);

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('v6-compat.example', {}, (err, addr) => (err ? reject(err) : resolve(addr)));
        })
      ).rejects.toThrow(/Disallowed resolved IPv6/);

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('nat64.example', { all: false }, (err, addr) =>
            err ? reject(err) : resolve(addr)
          );
        })
      ).rejects.toThrow(/Disallowed resolved IPv6/);

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('empty.example', {}, (err, addr) => (err ? reject(err) : resolve(addr)));
        })
      ).rejects.toThrow(/did not resolve/);

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('homelab.local', {}, (err, addr, family) =>
            err ? reject(err) : resolve({ addr, family })
          );
        })
      ).resolves.toEqual({ addr: '192.168.1.20', family: 4 });

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('homelab.local', { all: true }, (err, addrs) =>
            err ? reject(err) : resolve(addrs)
          );
        })
      ).resolves.toEqual([{ address: '192.168.1.20', family: 4 }]);

      const slowLookup = createAlertSafeDnsLookup(
        () => new Promise(() => undefined),
        10
      );
      await expect(
        new Promise((resolve, reject) => {
          slowLookup('slow.example', {}, (err, addr) => (err ? reject(err) : resolve(addr)));
        })
      ).rejects.toMatchObject({ code: 'ETIMEDOUT', name: 'TimeoutError' });

      const syncThrowingLookup = createAlertSafeDnsLookup(() => {
        throw new Error('sync lookup failure');
      }, 0);
      await expect(
        new Promise((resolve, reject) => {
          expect(() =>
            syncThrowingLookup('sync-throw.example', {}, (err, addr) =>
              err ? reject(err) : resolve(addr)
            )
          ).not.toThrow();
        })
      ).rejects.toThrow('sync lookup failure');
    });

    it('rejects uppercase/compressed NAT64 and ::/96 IPv4-compatible addresses in lookup and clamps NaN/Infinity/0.2/1e12 timeoutMs', async () => {
      const lookup = createAlertSafeDnsLookup(async (host) => {
        if (host === 'nat64-upper.example') {
          return [{ address: '64:FF9B:0:0::10.0.0.1', family: 6 }];
        }
        if (host === 'nat64-comp.example') {
          return [{ address: '64:ff9b::a9fe:a9fe', family: 6 }];
        }
        if (host === 'compat-zero.example') {
          return [{ address: '::0.0.0.2', family: 6 }];
        }
        throw Object.assign(new Error('DNS lookup failed'), { code: 'ENOTFOUND' });
      });

      for (const host of ['nat64-upper.example', 'nat64-comp.example', 'compat-zero.example', 'fail.example']) {
        await expect(
          new Promise((resolve, reject) => {
            lookup(host, { all: false }, (err, addr) => (err ? reject(err) : resolve(addr)));
          })
        ).rejects.toThrow();

        await expect(
          new Promise((resolve, reject) => {
            lookup(host, { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)));
          })
        ).rejects.toThrow();
      }

      for (const badUrl of [
        'https://[64:FF9B:0:0::10.0.0.1]/hook',
        'https://[64:ff9b::a9fe:a9fe]/hook',
        'https://[::0.0.0.2]/hook',
      ]) {
        expect(() => validateAlertWebhookUrl(badUrl)).toThrow(LokalnieError);
      }

      for (const [input, expected] of [
        [Number.NaN, DEFAULT_ALERT_TIMEOUT_MS],
        [Number.POSITIVE_INFINITY, DEFAULT_ALERT_TIMEOUT_MS],
        [0.2, 1],
        [1e12, MAX_ALERT_TIMEOUT_MS],
      ] as const) {
        const n = new SessionAlertNotifier({
          webhookUrl: 'https://hooks.example.com/hook',
          timeoutMs: input,
        });
        expect((n as unknown as { timeoutMs: number }).timeoutMs).toBe(expected);
      }
    });

    it('delivers pinned alerts over node:http without custom fetcher, blocks 302 redirects, and clamps timeoutMs', async () => {
      const receivedRequests: Array<{
        method?: string;
        userAgent?: string | string[];
        body: string;
      }> = [];
      let nextStatus = 204;
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          receivedRequests.push({
            method: req.method,
            userAgent: req.headers['user-agent'],
            body: Buffer.concat(chunks).toString('utf8'),
          });
          res.statusCode = nextStatus;
          if (nextStatus === 302) {
            res.setHeader('Location', 'http://169.254.169.254/latest/meta-data');
          }
          res.end();
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      try {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;

        const overflowNotifier = new SessionAlertNotifier({
          webhookUrl: `http://127.0.0.1:${port}/api/webhook/super-secret-hook-id`,
          timeoutMs: 999_999_999_999,
          minIntervalMs: 0,
        });
        expect((overflowNotifier as unknown as { timeoutMs: number }).timeoutMs).toBe(
          MAX_ALERT_TIMEOUT_MS
        );
        expect(overflowNotifier.getMaskedWebhookUrl()).toBe(`http://127.0.0.1:${port}/***`);

        const fractionalNotifier = new SessionAlertNotifier({
          webhookUrl: 'https://hooks.example.com/hook',
          timeoutMs: 0.5,
        });
        expect((fractionalNotifier as unknown as { timeoutMs: number }).timeoutMs).toBe(1);

        const invalidTimeoutNotifier = new SessionAlertNotifier({
          webhookUrl: 'https://hooks.example.com/hook',
          timeoutMs: 0,
        });
        expect((invalidTimeoutNotifier as unknown as { timeoutMs: number }).timeoutMs).toBe(
          DEFAULT_ALERT_TIMEOUT_MS
        );

        const sent = await overflowNotifier.notify('refresh_failed', 'allegrolokalnie.pl', {
          message: `Webhook failed for http://127.0.0.1:${port}/api/webhook/super-secret-hook-id`,
        });
        expect(sent).toBe(true);
        expect(receivedRequests).toHaveLength(1);
        expect(receivedRequests[0]?.method).toBe('POST');
        expect(receivedRequests[0]?.userAgent).toBe('allegro-lokalnie-mcp');
        const parsed = JSON.parse(receivedRequests[0]!.body) as { message: string };
        expect(parsed.message).not.toContain('super-secret-hook-id');
        expect(parsed.message).toContain(`http://127.0.0.1:${port}/***`);

        nextStatus = 302;
        expect(
          await overflowNotifier.notify('session_revoked', 'allegrolokalnie.pl', {
            message: 'redirect check',
          })
        ).toBe(false);
        expect(receivedRequests).toHaveLength(2);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('6. ExecFileSessionRefreshProvider', () => {
    it('rejects shell metacharacters, empty specs, and malformed JSON argv specs with LokalnieAuthError', () => {
      const invalidSpecs = [
        '',
        '   ',
        '/usr/local/bin/refresh; rm -rf /',
        '/usr/local/bin/refresh && echo pwn',
        '/usr/local/bin/refresh || true',
        '/usr/local/bin/refresh | cat',
        '/usr/local/bin/refresh `whoami`',
        '/usr/local/bin/refresh $(id)',
        '/usr/local/bin/refresh > /tmp/out',
        '["/usr/local/bin/refresh"',
        '[]',
        '[""]',
        '[123]',
      ];

      for (const spec of invalidSpecs) {
        expect(() => parseRefreshCommandSpec(spec)).toThrow(LokalnieAuthError);
        expect(() => new ExecFileSessionRefreshProvider({ commandSpec: spec })).toThrow(
          LokalnieAuthError
        );
      }
    });

    it('parses JSON argv arrays and plain paths and passes standard flags/env via DI executor', async () => {
      const executor = vi.fn<ExecFileExecutor>().mockResolvedValue({
        stdout: JSON.stringify({
          credential: '_ui_key=SFMyNTY.from_json; wdctx=w1',
          userAgent: 'Mozilla/5.0 TestAgent',
          expiresAtMs: 1_900_000_000_000,
        }),
        stderr: '',
      });

      const argvProvider = new ExecFileSessionRefreshProvider({
        commandSpec: '["/usr/local/bin/refresh.sh","--fast"]',
        timeoutMs: 12_000,
        executor,
      });

      const res1 = await argvProvider.refreshSession({
        domain: 'allegrolokalnie.pl',
        reason: 'expired',
      });
      expect(res1).toEqual({
        credential: '_ui_key=SFMyNTY.from_json; wdctx=w1',
        userAgent: 'Mozilla/5.0 TestAgent',
        expiresAtMs: 1_900_000_000_000,
      });
      expect(executor).toHaveBeenCalledWith(
        '/usr/local/bin/refresh.sh',
        ['--fast', '--platform=allegro_lokalnie', '--domain=allegrolokalnie.pl', '--reason=expired'],
        expect.objectContaining({
          shell: false,
          timeout: 12_000,
          env: expect.objectContaining({
            LOKALNIE_REFRESH_DOMAIN: 'allegrolokalnie.pl',
            LOKALNIE_REFRESH_REASON: 'expired',
          }),
        })
      );

      // Plain path + plain cookie string stdout + cookie JSON alias
      executor.mockResolvedValueOnce({
        stdout: '  _ui_key=SFMyNTY.plain_stdout; wdctx=w2  \n',
        stderr: '',
      });
      const plainProvider = new ExecFileSessionRefreshProvider({
        commandSpec: '/usr/local/bin/refresh-cookie',
        executor,
      });
      const res2 = await plainProvider.refreshSession({
        domain: 'allegrolokalnie.pl',
        reason: 'unauthorized',
      });
      expect(res2).toEqual({ credential: '_ui_key=SFMyNTY.plain_stdout; wdctx=w2' });
      expect(executor).toHaveBeenLastCalledWith(
        '/usr/local/bin/refresh-cookie',
        ['--platform=allegro_lokalnie', '--domain=allegrolokalnie.pl', '--reason=unauthorized'],
        expect.objectContaining({ shell: false })
      );

      executor.mockResolvedValueOnce({
        stdout: JSON.stringify({ cookie: '_ui_key=SFMyNTY.cookie_alias' }),
        stderr: '',
      });
      expect(
        await plainProvider.refreshSession({ domain: 'allegrolokalnie.pl', reason: 'revoked' })
      ).toEqual({ credential: '_ui_key=SFMyNTY.cookie_alias' });
    });

    it('returns undefined on empty stdout and supports push-style auth.json reload in AuthManager', async () => {
      const authedHtml = await readFixture('konto-obserwowane.html');
      const storage = new AuthStorage(authPath);
      const externalStorage = new AuthStorage(authPath);

      const executor = vi.fn<ExecFileExecutor>().mockImplementation(async () => {
        const mtimeBefore = await externalStorage.getFileMtimeMs();
        await externalStorage.saveSession({
          domain: 'allegrolokalnie.pl',
          cookies: { _ui_key: 'SFMyNTY.push_written_cookie', wdctx: 'w_push' },
          userId: '00000000-0000-0000-0000-000000000001',
          obtainedAt: Date.now(),
          expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
        });
        await ensureDistinctMtime(authPath, mtimeBefore);
        return { stdout: '   \n', stderr: '' };
      });

      const provider = new ExecFileSessionRefreshProvider({
        commandSpec: '/usr/local/bin/push-refresh',
        executor,
      });

      const http = createClient(
        vi.fn<HttpRequester>().mockResolvedValue({
          statusCode: 200,
          headers: {},
          body: authedHtml,
        }),
        { sessionRefreshProvider: provider }
      );
      const manager = createManager(http, storage);

      const session = await manager.ensureAuthenticatedSession('allegrolokalnie.pl');
      expect(executor).toHaveBeenCalledTimes(1);
      expect(session.userId).toBe('00000000-0000-0000-0000-000000000001');
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'SFMyNTY.push_written_cookie'
      );
    });

    it('redacts secrets on non-zero exit / timeout and handles malformed JSON stdout', async () => {
      const executor = vi
        .fn<ExecFileExecutor>()
        .mockRejectedValueOnce(
          Object.assign(new Error('Command failed: _ui_key=SFMyNTY.leaked_cmd_secret'), {
            code: 1,
            stderr: '_ui_key=SFMyNTY.leaked_stderr_secret',
          })
        )
        .mockRejectedValueOnce(
          Object.assign(new Error('Timed out'), {
            killed: true,
            code: 'ETIMEDOUT',
            signal: 'SIGTERM',
          })
        )
        .mockResolvedValueOnce({ stdout: '{broken-json', stderr: '' });

      const provider = new ExecFileSessionRefreshProvider({
        commandSpec: '/usr/local/bin/failing-refresh',
        timeoutMs: 2_500,
        executor,
      });

      const err1 = await provider
        .refreshSession({ domain: 'allegrolokalnie.pl', reason: 'expired' })
        .catch((e: unknown) => e);
      expect(err1).toBeInstanceOf(LokalnieAuthError);
      expect((err1 as Error).message).not.toContain('leaked_cmd_secret');
      expect((err1 as Error).message).not.toContain('leaked_stderr_secret');

      await expect(
        provider.refreshSession({ domain: 'allegrolokalnie.pl', reason: 'expired' })
      ).rejects.toThrow(/2500ms timeout/);

      await expect(
        provider.refreshSession({ domain: 'allegrolokalnie.pl', reason: 'expired' })
      ).rejects.toThrow(/malformed JSON/i);
    });

    it('createDefaultRefreshProviderFromEnv reads LOKALNIE_AUTH_REFRESH_CMD and timeout safely', () => {
      expect(createDefaultRefreshProviderFromEnv()).toBeUndefined();

      process.env.LOKALNIE_AUTH_REFRESH_CMD = '/usr/local/bin/refresh-cookie';
      process.env.LOKALNIE_AUTH_REFRESH_TIMEOUT_MS = '45000';
      expect(createDefaultRefreshProviderFromEnv()).toBeInstanceOf(
        ExecFileSessionRefreshProvider
      );

      process.env.LOKALNIE_AUTH_REFRESH_TIMEOUT_MS = 'not-a-number';
      expect(createDefaultRefreshProviderFromEnv()).toBeInstanceOf(
        ExecFileSessionRefreshProvider
      );
    });

    it('redacts command paths, flags, and cookie secrets (wdctx, _cmuid, JSON _ui_key) from logger.error stderr output', async () => {
      process.env.LOKALNIE_LOG_LEVEL = 'error';
      const stderrChunks: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write);

      const executor = vi.fn<ExecFileExecutor>().mockRejectedValue(
        Object.assign(new Error('Command failed: /opt/bin/secret-tool --api-key=XYZ'), {
          code: 1,
          stderr: 'wdctx=WD_SECRET; _cmuid=CM_SECRET; {"_ui_key":"UI_SECRET"}',
        })
      );

      const provider = new ExecFileSessionRefreshProvider({
        commandSpec: '["/opt/bin/secret-tool","--api-key=XYZ"]',
        executor,
      });

      await expect(
        provider.refreshSession({ domain: 'allegrolokalnie.pl', reason: 'expired' })
      ).rejects.toThrow(LokalnieAuthError);

      const stderrOutput = stderrChunks.join('');
      expect(stderrOutput).toContain('Session refresh command execution failed');
      expect(stderrOutput).not.toContain('/opt/bin/secret-tool');
      expect(stderrOutput).not.toContain('--api-key=XYZ');
      expect(stderrOutput).not.toContain('WD_SECRET');
      expect(stderrOutput).not.toContain('CM_SECRET');
      expect(stderrOutput).not.toContain('UI_SECRET');
    });

    it('clamps LOKALNIE_AUTH_REFRESH_TIMEOUT_MS=999999999999 to MAX_REFRESH_TIMEOUT_MS (2_147_483_647)', async () => {
      expect(MAX_REFRESH_TIMEOUT_MS).toBe(2_147_483_647);

      process.env.LOKALNIE_AUTH_REFRESH_CMD = '/usr/local/bin/refresh-cookie';
      process.env.LOKALNIE_AUTH_REFRESH_TIMEOUT_MS = '999999999999';

      const providerFromEnv = createDefaultRefreshProviderFromEnv();
      expect(providerFromEnv).toBeInstanceOf(ExecFileSessionRefreshProvider);
      expect((providerFromEnv as unknown as { timeoutMs: number }).timeoutMs).toBe(2_147_483_647);

      const executor = vi.fn<ExecFileExecutor>().mockResolvedValue({
        stdout: '_ui_key=SFMyNTY.clamped_timeout_ok',
        stderr: '',
      });
      const providerWithExecutor = new ExecFileSessionRefreshProvider({
        commandSpec: '/usr/local/bin/refresh-cookie',
        timeoutMs: 999_999_999_999,
        executor,
      });
      await providerWithExecutor.refreshSession({ domain: 'allegrolokalnie.pl', reason: 'expired' });
      expect(executor).toHaveBeenCalledWith(
        '/usr/local/bin/refresh-cookie',
        ['--platform=allegro_lokalnie', '--domain=allegrolokalnie.pl', '--reason=expired'],
        expect.objectContaining({
          timeout: 2_147_483_647,
        })
      );
    });
  });

  describe('7. Keep-Alive Heartbeat', () => {
    it('clamps intervals below 15 minutes, rejects <= 0, calls .unref(), runs GET /konto/oferty/obserwowane, and cleans up on stopKeepAlive()', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      const authedHtml = await readFixture('konto-obserwowane.html');
      const requester = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {},
        body: authedHtml,
      });

      const http = createClient(requester);
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.keepalive_tok' },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: Date.now(),
        expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
      });

      const manager = createManager(http, storage);

      expect(manager.startKeepAlive(undefined)).toBe(false);
      expect(manager.startKeepAlive(0)).toBe(false);
      expect(manager.startKeepAlive(-5_000)).toBe(false);
      expect(manager.isKeepAliveEnabled()).toBe(false);

      const unrefSpy = vi.fn();
      const realSetInterval = globalThis.setInterval;
      const setIntervalSpy = vi
        .spyOn(globalThis, 'setInterval')
        .mockImplementation(((fn: (...args: unknown[]) => void, delay?: number) => {
          const handle = realSetInterval(fn, delay);
          const originalUnref = handle.unref.bind(handle);
          handle.unref = () => {
            unrefSpy();
            return originalUnref();
          };
          return handle;
        }) as typeof setInterval);

      // Interval below 15 min is clamped up to MIN_KEEPALIVE_INTERVAL_MS (900_000)
      expect(manager.startKeepAlive(1_000, 'allegrolokalnie.pl')).toBe(true);
      expect(manager.isKeepAliveEnabled()).toBe(true);
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), MIN_KEEPALIVE_INTERVAL_MS);
      expect(unrefSpy).toHaveBeenCalledTimes(1);

      // 14 minutes -> no heartbeat yet
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(requester).not.toHaveBeenCalled();

      // Reaches 15 minutes -> executes GET /konto/oferty/obserwowane
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(requester).toHaveBeenCalledTimes(1);
      });
      expect(String(requester.mock.calls[0]?.[0]?.url)).toBe(
        'https://allegrolokalnie.pl/konto/oferty/obserwowane'
      );

      // stopKeepAlive() clears timer cleanly
      manager.stopKeepAlive();
      expect(manager.isKeepAliveEnabled()).toBe(false);

      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(requester).toHaveBeenCalledTimes(1);
    });

    it('skips keep-alive tick silently when unauthenticated or WAF-blocked', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      const requester = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 429,
        headers: {},
        body: 'allegrocaptcha challenge',
      });

      const http = createClient(requester);
      const storage = new AuthStorage(authPath);
      const manager = createManager(http, storage);

      expect(manager.startKeepAlive(MIN_KEEPALIVE_INTERVAL_MS, 'allegrolokalnie.pl')).toBe(true);

      // 1. Unauthenticated -> skips silently
      await vi.advanceTimersByTimeAsync(MIN_KEEPALIVE_INTERVAL_MS);
      expect(requester).not.toHaveBeenCalled();

      // 2. Authenticated but WAF-blocked -> skips silently
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.waf_test_tok' },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: Date.now(),
        expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
      });

      await expect(
        http.requestText({
          url: 'https://allegrolokalnie.pl/oferty',
          method: 'GET',
          domain: 'allegrolokalnie.pl',
        })
      ).rejects.toThrow();
      expect(http.getWafStatus('allegrolokalnie.pl').blocked).toBe(true);

      requester.mockClear();
      await vi.advanceTimersByTimeAsync(MIN_KEEPALIVE_INTERVAL_MS);
      expect(requester).not.toHaveBeenCalled();
    });

    it('clamps LOKALNIE_KEEPALIVE_INTERVAL_MS=999999999999 to MAX_TIMER_MS (2_147_483_647) without TimeoutOverflowWarning', () => {
      expect(MAX_TIMER_MS).toBe(2_147_483_647);
      process.env.LOKALNIE_KEEPALIVE_INTERVAL_MS = '999999999999';

      const http = createClient(vi.fn<HttpRequester>());
      const storage = new AuthStorage(authPath);
      const manager = createManager(http, storage);

      const realSetInterval = globalThis.setInterval;
      const setIntervalSpy = vi
        .spyOn(globalThis, 'setInterval')
        .mockImplementation(((fn: (...args: unknown[]) => void, delay?: number) => {
          return realSetInterval(fn, delay);
        }) as typeof setInterval);
      const emitWarningSpy = vi.spyOn(process, 'emitWarning');

      try {
        expect(manager.startKeepAlive(undefined, 'allegrolokalnie.pl')).toBe(true);
        expect(manager.isKeepAliveEnabled()).toBe(true);
        expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_MS);

        const timeoutOverflowWarnings = emitWarningSpy.mock.calls.filter((call) => {
          const first = call[0];
          const second = call[1];
          const msg = first instanceof Error ? first.message : String(first);
          const name = first instanceof Error ? first.name : typeof second === 'string' ? second : '';
          return name === 'TimeoutOverflowWarning' || msg.includes('TimeoutOverflowWarning');
        });
        expect(timeoutOverflowWarnings).toHaveLength(0);
      } finally {
        manager.stopKeepAlive();
      }
    });
  });

  describe('8. Corrupt Storage Backup, CSRF Rotation Persistence & CookieJar Anti-Poisoning', () => {
    it('logs warning without secrets on SyntaxError, backs up to .corrupt.<ts> (0o600) before save(), and resets pendingCorruptBackup on null/[] JSON', async () => {
      process.env.LOKALNIE_LOG_LEVEL = 'warn';
      const stderrChunks: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write);

      const corruptPayload = '{"sessions":{"allegrolokalnie.pl":{"cookies":{"_ui_key":"SFMyNTY.CORRUPT_SECRET_VAL"';
      await fs.writeFile(authPath, corruptPayload, 'utf-8');

      const storage = new AuthStorage(authPath);
      const loaded = await storage.load();
      expect(loaded).toEqual({ version: 1, sessions: {} });

      const stderrOutput = stderrChunks.join('');
      expect(stderrOutput).toContain('Failed to parse auth storage JSON; backing up before next write');
      expect(stderrOutput).not.toContain('CORRUPT_SECRET_VAL');

      // Backup is created when save() overwrites auth.json
      await storage.save({
        version: 1,
        sessions: {
          'allegrolokalnie.pl': {
            domain: 'allegrolokalnie.pl',
            cookies: { _ui_key: 'SFMyNTY.recovered' },
            userId: 'recovered-user',
            obtainedAt: Date.now(),
            expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
          },
        },
      });

      const entriesAfterSave = await fs.readdir(tempDir);
      const backupFiles = entriesAfterSave.filter((name) => name.startsWith('auth.json.corrupt.'));
      expect(backupFiles).toHaveLength(1);
      const backupPath = path.join(tempDir, backupFiles[0]!);
      expect(await fs.readFile(backupPath, 'utf-8')).toBe(corruptPayload);
      if (process.platform !== 'win32') {
        const stat = await fs.stat(backupPath);
        expect(stat.mode & 0o777).toBe(0o600);
      }

      // Subsequent save() does NOT create another .corrupt.* backup
      await storage.save({ version: 1, sessions: {} });
      const entriesAfterSecondSave = await fs.readdir(tempDir);
      expect(
        entriesAfterSecondSave.filter((name) => name.startsWith('auth.json.corrupt.'))
      ).toHaveLength(1);

      // Valid non-object JSON ('null' and '[]') resets pendingCorruptBackup so save() creates NO backup
      for (const nonObjectJson of ['null', '[]']) {
        const resetPath = path.join(tempDir, `reset-${nonObjectJson === 'null' ? 'null' : 'arr'}.json`);
        const resetStorage = new AuthStorage(resetPath);
        await fs.writeFile(resetPath, '{broken_json', 'utf-8');
        await resetStorage.load();

        await fs.writeFile(resetPath, nonObjectJson, 'utf-8');
        expect(await resetStorage.load()).toEqual({ version: 1, sessions: {} });
        await resetStorage.save({ version: 1, sessions: {} });

        const files = await fs.readdir(tempDir);
        const unexpectedBackups = files.filter((f) =>
          f.startsWith(`${path.basename(resetPath)}.corrupt.`)
        );
        expect(unexpectedBackups).toHaveLength(0);
      }
    });

    it('persists rotated CSRF token from authenticated 2xx data-config HTML (with & without Set-Cookie) without sliding expiresAt unless _ui_key rotates', async () => {
      const baseAuthedHtml = await readFixture('konto-obserwowane.html');
      const htmlCsrfNoCookie = baseAuthedHtml.replace('REDACTED_CSRF_TOKEN', 'csrf_no_set_cookie_2');
      const htmlCsrfWithWdctx = baseAuthedHtml.replace('REDACTED_CSRF_TOKEN', 'csrf_with_wdctx_3');
      const htmlCsrfWithUiKey = baseAuthedHtml.replace('REDACTED_CSRF_TOKEN', 'csrf_with_uikey_4');

      const requester = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: htmlCsrfNoCookie,
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'set-cookie': ['wdctx=wdctx_rot_3; Path=/'] },
          body: htmlCsrfWithWdctx,
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'set-cookie': ['_ui_key=SFMyNTY.uikey_rot_4; Path=/; HttpOnly'] },
          body: htmlCsrfWithUiKey,
        });

      const http = createClient(requester);
      const storage = new AuthStorage(authPath);
      const now = Date.now();
      const initialVerifiedAt = now - 60_000;
      const initialExpiresAt = now + 5 * 24 * 60 * 60 * 1000;

      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.initial_steady', wdctx: 'wdctx_v1' },
        csrfToken: 'csrf_initial_1',
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: now - 120_000,
        verifiedAt: initialVerifiedAt,
        expiresAt: initialExpiresAt,
      });

      const manager = createManager(http, storage);
      await manager.ensureAuthenticatedSession('allegrolokalnie.pl');

      // 1. Authenticated 2xx data-config HTML WITHOUT Set-Cookie
      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferta/item-1',
        domain: 'allegrolokalnie.pl',
      });
      expect(manager.getCachedCsrfToken('allegrolokalnie.pl')).toBe('csrf_no_set_cookie_2');
      let stored = await storage.getSession('allegrolokalnie.pl');
      expect(stored?.csrfToken).toBe('csrf_no_set_cookie_2');
      expect(stored?.verifiedAt).toBeGreaterThan(initialVerifiedAt);
      expect(stored?.expiresAt).toBe(initialExpiresAt);

      // 2. Authenticated 2xx data-config HTML WITH non-_ui_key Set-Cookie (wdctx)
      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferta/item-2',
        domain: 'allegrolokalnie.pl',
      });
      expect(manager.getCachedCsrfToken('allegrolokalnie.pl')).toBe('csrf_with_wdctx_3');
      stored = await storage.getSession('allegrolokalnie.pl');
      expect(stored?.csrfToken).toBe('csrf_with_wdctx_3');
      expect(stored?.cookies.wdctx).toBe('wdctx_rot_3');
      expect(stored?.expiresAt).toBe(initialExpiresAt);

      // 3. Authenticated 2xx data-config HTML WITH _ui_key rotation -> slides expiresAt
      const beforeUiRot = Date.now();
      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferta/item-3',
        domain: 'allegrolokalnie.pl',
      });
      const afterUiRot = Date.now();
      expect(manager.getCachedCsrfToken('allegrolokalnie.pl')).toBe('csrf_with_uikey_4');
      stored = await storage.getSession('allegrolokalnie.pl');
      expect(stored?.csrfToken).toBe('csrf_with_uikey_4');
      expect(stored?.cookies._ui_key).toBe('SFMyNTY.uikey_rot_4');
      expect(stored?.expiresAt).toBeGreaterThan(initialExpiresAt);
      expect(stored?.expiresAt).toBeGreaterThanOrEqual(beforeUiRot + DEFAULT_SESSION_TTL_MS - 1_000);
      expect(stored?.expiresAt).toBeLessThanOrEqual(afterUiRot + DEFAULT_SESSION_TTL_MS + 1_000);
    });

    it('protects in-memory CookieJar _ui_key against 3xx redirects, 4xx/5xx errors, anonymous 200 HTML, and 2xx JSON API _ui_key rotation while allowing wdctx/_cmuid on 2xx JSON', async () => {
      const authedHtml = await readFixture('konto-obserwowane.html');
      const anonHtml = await readFixture('oferty-gpus-auctions.html');
      const now = Date.now();
      const trustedUiKey = 'SFMyNTY.trusted_in_memory_key';
      const originalExpiresAt = now + 7 * 24 * 60 * 60 * 1000;

      const requester = vi
        .fn<HttpRequester>()
        // 1a. 302 redirect returned directly (allowRedirectResponse: true -> line 1933 ingestResponseCookies)
        .mockResolvedValueOnce({
          statusCode: 302,
          headers: {
            location: 'https://allegrolokalnie.pl/logowanie',
            'set-cookie': ['_ui_key=POISON_302; Path=/', 'wdctx=POISON_302_W; Path=/'],
          },
          body: '',
        })
        // 1b. 302 redirect hop followed by authenticated 200 (manualRedirects: true -> line 2206 ingestResponseCookies)
        .mockResolvedValueOnce({
          statusCode: 302,
          headers: {
            location: 'https://allegrolokalnie.pl/konto/oferty/obserwowane',
            'set-cookie': ['_ui_key=POISON_302_HOP; Path=/', 'wdctx=POISON_302_HOP_W; Path=/'],
          },
          body: '',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: authedHtml,
        })
        // 2. 404
        .mockResolvedValueOnce({
          statusCode: 404,
          headers: { 'set-cookie': ['_ui_key=POISON_404; Path=/', 'wdctx=POISON_404_W; Path=/'] },
          body: 'Not Found',
        })
        // 3. 500
        .mockResolvedValueOnce({
          statusCode: 500,
          headers: { 'set-cookie': ['_ui_key=POISON_500; Path=/', 'wdctx=POISON_500_W; Path=/'] },
          body: 'Internal Server Error',
        })
        // 4. Anonymous 200 data-config HTML
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {
            'set-cookie': ['_ui_key=POISON_ANON_200; Path=/', 'wdctx=POISON_ANON_W; Path=/'],
          },
          body: anonHtml,
        })
        // 5. 2xx JSON API with _ui_key + wdctx + _cmuid
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {
            'content-type': 'application/json',
            'set-cookie': [
              '_ui_key=POISON_JSON_UIKEY; Path=/',
              'wdctx=ALLOWED_JSON_WDCTX; Path=/',
              '_cmuid=ALLOWED_JSON_CMUID; Path=/',
            ],
          },
          body: JSON.stringify({ ok: true }),
        });

      const http = createClient(requester, { maxRetries: 0 });
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: {
          _ui_key: trustedUiKey,
          wdctx: 'initial_wdctx',
          _cmuid: 'initial_cmuid',
        },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: now - 60_000,
        verifiedAt: now - 60_000,
        expiresAt: originalExpiresAt,
      });

      const manager = createManager(http, storage);
      await manager.ensureAuthenticatedSession('allegrolokalnie.pl');

      // 1a. 3xx direct response
      const redirRes = await http.requestText({
        url: 'https://allegrolokalnie.pl/konto/oferty/obserwowane',
        domain: 'allegrolokalnie.pl',
        followRedirect: false,
        allowRedirectResponse: true,
      });
      expect(redirRes.statusCode).toBe(302);
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        trustedUiKey
      );
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe(
        'initial_wdctx'
      );

      // 1b. 3xx manual redirect hop -> 200
      const followedRes = await http.requestText({
        url: 'https://allegrolokalnie.pl/konto',
        domain: 'allegrolokalnie.pl',
        manualRedirects: true,
      });
      expect(followedRes.statusCode).toBe(200);
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        trustedUiKey
      );
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe(
        'initial_wdctx'
      );

      // 2. 4xx error
      await expect(
        http.requestText({
          url: 'https://allegrolokalnie.pl/oferta/missing',
          domain: 'allegrolokalnie.pl',
        })
      ).rejects.toThrow(LokalnieApiError);
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        trustedUiKey
      );
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe(
        'initial_wdctx'
      );

      // 3. 5xx error
      await expect(
        http.requestText({
          url: 'https://allegrolokalnie.pl/oferta/boom',
          domain: 'allegrolokalnie.pl',
        })
      ).rejects.toThrow(LokalnieApiError);
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        trustedUiKey
      );
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe(
        'initial_wdctx'
      );

      // 4. Anonymous 200 data-config HTML -> blocks in-memory _ui_key and wdctx poisoning
      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferty',
        domain: 'allegrolokalnie.pl',
      });
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        trustedUiKey
      );
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe(
        'initial_wdctx'
      );

      // Re-arm active verifiedUserId and test 5. 2xx JSON API
      await manager.ensureAuthenticatedSession('allegrolokalnie.pl');
      await http.requestJson({
        url: 'https://allegrolokalnie.pl/mobile_api',
        method: 'POST',
        domain: 'allegrolokalnie.pl',
        json: { query: '{ ok }' },
      });

      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        trustedUiKey
      );
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe(
        'ALLOWED_JSON_WDCTX'
      );
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_cmuid')).toBe(
        'ALLOWED_JSON_CMUID'
      );

      const persisted = await storage.getSession('allegrolokalnie.pl');
      expect(persisted?.cookies._ui_key).toBe(trustedUiKey);
      expect(persisted?.cookies.wdctx).toBe('ALLOWED_JSON_WDCTX');
      expect(persisted?.cookies._cmuid).toBe('ALLOWED_JSON_CMUID');
      expect(persisted?.expiresAt).toBe(originalExpiresAt);
    });

    it('handles file deletion between load() and save(), repeated load() -> load() -> save(), and concurrent updateSessionCookies + saveSession on corrupt JSON', async () => {
      // 1. Deleted between load() and save() -> no .corrupt.* file, clean save, resets flag
      const deletedPath = path.join(tempDir, 'deleted-between.json');
      await fs.writeFile(deletedPath, '{"broken":', 'utf-8');
      const delStorage = new AuthStorage(deletedPath);
      expect(await delStorage.load()).toEqual({ version: 1, sessions: {} });
      await fs.unlink(deletedPath);

      await delStorage.save({
        version: 1,
        sessions: {
          'allegrolokalnie.pl': {
            domain: 'allegrolokalnie.pl',
            cookies: { _ui_key: 'SFMyNTY.after_delete' },
            userId: 'user-after-del',
            obtainedAt: Date.now(),
            expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
          },
        },
      });
      const filesAfterDel = await fs.readdir(tempDir);
      expect(filesAfterDel.filter((f) => f.startsWith('deleted-between.json.corrupt.'))).toHaveLength(0);
      expect((await delStorage.getSession('allegrolokalnie.pl'))?.userId).toBe('user-after-del');

      // 2. load() -> load() -> save() on persistent corrupt JSON creates 1 backup
      const dblPath = path.join(tempDir, 'double-load.json');
      await fs.writeFile(dblPath, '{"broken_twice":', 'utf-8');
      const dblStorage = new AuthStorage(dblPath);
      expect(await dblStorage.load()).toEqual({ version: 1, sessions: {} });
      expect(await dblStorage.load()).toEqual({ version: 1, sessions: {} });
      await dblStorage.save({ version: 1, sessions: {} });
      const filesAfterDbl = await fs.readdir(tempDir);
      expect(filesAfterDbl.filter((f) => f.startsWith('double-load.json.corrupt.'))).toHaveLength(1);

      // 3a. Concurrent updateSessionCookies -> saveSession on corrupt JSON
      const concPath1 = path.join(tempDir, 'conc-corrupt-1.json');
      await fs.writeFile(concPath1, '{"corrupt_conc_1":', 'utf-8');
      const concStorage1 = new AuthStorage(concPath1);

      const [updRes1] = await Promise.all([
        concStorage1.updateSessionCookies('allegrolokalnie.pl', { wdctx: 'w_noop' }),
        concStorage1.saveSession({
          domain: 'allegrolokalnie.pl',
          cookies: { _ui_key: 'SFMyNTY.conc_recovered_1' },
          userId: 'conc-user-1',
          obtainedAt: Date.now(),
          expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
        }),
      ]);
      expect(updRes1).toEqual({ updated: false, uiKeyRotated: false });
      const filesConc1 = await fs.readdir(tempDir);
      expect(filesConc1.filter((f) => f.startsWith('conc-corrupt-1.json.corrupt.'))).toHaveLength(1);
      expect((await concStorage1.getSession('allegrolokalnie.pl'))?.userId).toBe('conc-user-1');

      // 3b. Concurrent saveSession -> updateSessionCookies on corrupt JSON
      const concPath2 = path.join(tempDir, 'conc-corrupt-2.json');
      await fs.writeFile(concPath2, '{"corrupt_conc_2":', 'utf-8');
      const concStorage2 = new AuthStorage(concPath2);

      const [, updRes2] = await Promise.all([
        concStorage2.saveSession({
          domain: 'allegrolokalnie.pl',
          cookies: { _ui_key: 'SFMyNTY.conc_recovered_2', wdctx: 'w_old' },
          userId: 'conc-user-2',
          obtainedAt: Date.now(),
          expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
        }),
        concStorage2.updateSessionCookies('allegrolokalnie.pl', { wdctx: 'w_new' }),
      ]);
      expect(updRes2).toEqual({ updated: true, uiKeyRotated: false });
      const filesConc2 = await fs.readdir(tempDir);
      expect(filesConc2.filter((f) => f.startsWith('conc-corrupt-2.json.corrupt.'))).toHaveLength(1);
      expect((await concStorage2.getSession('allegrolokalnie.pl'))?.cookies.wdctx).toBe('w_new');
    });

    it('blocks _ui_key=; Max-Age=0 on anonymous 2xx data-config HTML and cleans up reloadingFromDisk on sync/async verify errors', async () => {
      const authedHtml = await readFixture('konto-obserwowane.html');
      const anonHtml = await readFixture('oferty-gpus-auctions.html');
      const trustedUiKey = 'SFMyNTY.trusted_maxage_key';

      const req = vi
        .fn<HttpRequester>()
        // 1. Anonymous 200 data-config HTML with Set-Cookie: _ui_key=; Max-Age=0
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {
            'set-cookie': ['_ui_key=; Max-Age=0; Path=/', 'wdctx=; Max-Age=0; Path=/'],
          },
          body: anonHtml,
        })
        // 2. Async failure in getAuthStatus(stored, true)
        .mockRejectedValueOnce(new Error('async verify boom'))
        // 3. Sync throw inside requester during completeLogin
        .mockImplementationOnce(() => {
          throw new Error('sync verify boom');
        })
        // 4. Async failure in ensureAuthenticatedSession (env)
        .mockResolvedValueOnce({
          statusCode: 401,
          headers: {},
          body: 'Unauthorized',
        });

      const http = createClient(req, { maxRetries: 0 });
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: trustedUiKey, wdctx: 'w_keep' },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: Date.now(),
        expiresAt: Date.now() + DEFAULT_SESSION_TTL_MS,
      });

      const manager = createManager(http, storage);
      await manager.ensureAuthenticatedSession('allegrolokalnie.pl');

      // 1. Anonymous 200 data-config HTML with Max-Age=0 must NOT delete _ui_key or wdctx
      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferty',
        domain: 'allegrolokalnie.pl',
      });
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        trustedUiKey
      );
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe('w_keep');
      expect((await storage.getSession('allegrolokalnie.pl'))?.cookies._ui_key).toBe(trustedUiKey);

      const reloadingSet = (manager as unknown as { reloadingFromDisk: Set<string> })
        .reloadingFromDisk;

      // 2. getAuthStatus(stored, true) async error -> reloadingFromDisk cleaned up
      const statusAfterAsyncErr = await manager.getAuthStatus('allegrolokalnie.pl', true);
      expect(statusAfterAsyncErr.remoteVerified).toBe(false);
      expect(reloadingSet.has('allegrolokalnie.pl')).toBe(false);

      // 3. completeLogin sync throw -> reloadingFromDisk cleaned up
      await expect(
        manager.completeLogin('_ui_key=SFMyNTY.sync_fail', 'allegrolokalnie.pl')
      ).rejects.toThrow('sync verify boom');
      expect(reloadingSet.has('allegrolokalnie.pl')).toBe(false);

      // 4. ensureAuthenticatedSession(env) 401 -> reloadingFromDisk cleaned up
      process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=SFMyNTY.env_fail_cleanup';
      await expect(manager.ensureAuthenticatedSession('allegrolokalnie.pl')).rejects.toThrow(
        LokalnieApiError
      );
      expect(reloadingSet.has('allegrolokalnie.pl')).toBe(false);

      // Guard still active after cleanup (not stuck in reloadingFromDisk)
      delete process.env.LOKALNIE_SESSION_COOKIE;
      req.mockResolvedValueOnce({ statusCode: 200, headers: {}, body: authedHtml });
      await manager.getAuthStatus('allegrolokalnie.pl', true);
      req.mockResolvedValueOnce({
        statusCode: 404,
        headers: { 'set-cookie': ['_ui_key=POISON_AFTER_CLEANUP; Path=/'] },
        body: 'Not Found',
      });
      await expect(
        http.requestText({ url: 'https://allegrolokalnie.pl/missing', domain: 'allegrolokalnie.pl' })
      ).rejects.toThrow(LokalnieApiError);
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        trustedUiKey
      );
    });

    it('preserves _ui_key in both CookieJar and auth.json when authenticated 2xx data-config HTML sends _ui_key=; Max-Age=0 while allowing wdctx and non-empty _ui_key rotation', async () => {
      const authedHtml = await readFixture('konto-obserwowane.html');
      const trustedUiKey = 'SFMyNTY.steady_trusted_key';
      const now = Date.now();
      const initialExpiresAt = now + 7 * 24 * 60 * 60 * 1000;

      const req = vi
        .fn<HttpRequester>()
        // 1. Authenticated 2xx data-config HTML with _ui_key=; Max-Age=0 alongside wdctx=w2
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {
            'set-cookie': ['_ui_key=; Max-Age=0; Path=/', 'wdctx=w2; Path=/'],
          },
          body: authedHtml,
        })
        // 2. Authenticated 2xx data-config HTML with non-empty _ui_key rotation
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {
            'set-cookie': ['_ui_key=SFMyNTY.rotated_non_empty; Path=/; HttpOnly'],
          },
          body: authedHtml,
        });

      const http = createClient(req, { maxRetries: 0 });
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: trustedUiKey, wdctx: 'w1' },
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: now - 60_000,
        verifiedAt: now - 60_000,
        expiresAt: initialExpiresAt,
      });

      const manager = createManager(http, storage);
      await manager.ensureAuthenticatedSession('allegrolokalnie.pl');

      // 1. Max-Age=0 deletion for _ui_key is prevented in both jar & auth.json, while wdctx=w2 is updated
      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferta/auth-maxage',
        domain: 'allegrolokalnie.pl',
      });
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        trustedUiKey
      );
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe('w2');

      const afterMaxAge = await storage.getSession('allegrolokalnie.pl');
      expect(afterMaxAge?.cookies._ui_key).toBe(trustedUiKey);
      expect(afterMaxAge?.cookies.wdctx).toBe('w2');
      expect(afterMaxAge?.expiresAt).toBe(initialExpiresAt);

      // 2. Non-empty _ui_key rotation still succeeds in both jar & auth.json and slides expiresAt
      await http.requestText({
        url: 'https://allegrolokalnie.pl/oferta/auth-rotate',
        domain: 'allegrolokalnie.pl',
      });
      expect(await http.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'SFMyNTY.rotated_non_empty'
      );
      const afterRotation = await storage.getSession('allegrolokalnie.pl');
      expect(afterRotation?.cookies._ui_key).toBe('SFMyNTY.rotated_non_empty');
      expect(afterRotation?.cookies.wdctx).toBe('w2');
      expect(afterRotation?.expiresAt).toBeGreaterThan(initialExpiresAt);
    });
  });
});

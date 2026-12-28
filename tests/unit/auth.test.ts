import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractAuthStateFromHtml, AuthManager } from '../../src/auth/manager.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { LokalnieAdapter } from '../../src/adapters/lokalnie.js';
import { LokalnieHttpClient, type HttpRequester } from '../../src/http/client.js';
import { LokalnieAuthError, LokalnieWafError } from '../../src/http/errors.js';
import { registerAuthTools } from '../../src/tools/auth.tools.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

describe('Milestone 2 — AuthStorage, AuthManager & 4 Auth Tools', () => {
  let tempDir: string;
  let authPath: string;
  const originalEnv = { ...process.env };
  const clients: LokalnieHttpClient[] = [];

  const createClient = (requester?: HttpRequester, extra: Record<string, unknown> = {}) => {
    const c = new LokalnieHttpClient({
      requester,
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
      ...extra,
    });
    clients.push(c);
    return c;
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalnie-auth-test-'));
    authPath = path.join(tempDir, 'auth.json');
    delete process.env.LOKALNIE_SESSION_COOKIE;
    delete process.env.LOKALNIE_AUTH_PATH;
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    while (clients.length > 0) {
      clients.pop()?.destroy();
    }
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('distinguishes anonymous current_user: {} from authenticated konto HTML using node-html-parser', async () => {
    const anonHtml = await fs.readFile(path.join(FIXTURES_DIR, 'oferty-gpus-auctions.html'), 'utf-8');
    const anonState = extractAuthStateFromHtml(anonHtml);
    expect(anonState.authenticated).toBe(false);
    expect(anonState.userId).toBeUndefined();
    expect(anonState.csrfToken).toBe('REDACTED_CSRF_TOKEN');

    const authedHtml = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');
    const authedState = extractAuthStateFromHtml(authedHtml);
    expect(authedState.authenticated).toBe(true);
    expect(authedState.userId).toBe('00000000-0000-0000-0000-000000000001');
    expect(authedState.allegroId).toBe(999999999);
    expect(authedState.hasUserToken).toBe(true);
    expect(authedState.csrfToken).toBe('REDACTED_CSRF_TOKEN');
  });

  it('never treats an anonymous _ui_key cookie in CookieJar as authenticated', async () => {
    const anonHtml = await fs.readFile(path.join(FIXTURES_DIR, 'oferty-gpus-auctions.html'), 'utf-8');
    const mockRequester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: anonHtml,
    });
    const httpClient = createClient(mockRequester);
    await httpClient.getCookieJar().setCookies('allegrolokalnie.pl', { _ui_key: 'anon_cookie' });

    const storage = new AuthStorage(authPath);
    const manager = new AuthManager(httpClient, storage);

    expect(await manager.isAuthenticatedHint('allegrolokalnie.pl')).toBe(false);
    await expect(manager.completeLogin('anon_cookie')).rejects.toThrow(LokalnieAuthError);
    // Jar restored cleanly on failed login
    expect(await httpClient.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
      'anon_cookie'
    );
  });

  it('gives LOKALNIE_SESSION_COOKIE strict precedence over expired auth.json', async () => {
    const authedHtml = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');
    const mockRequester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: authedHtml,
    });
    const httpClient = createClient(mockRequester);
    const storage = new AuthStorage(authPath);

    // Save an expired disk session
    await storage.saveSession({
      domain: 'allegrolokalnie.pl',
      cookies: { _ui_key: 'stale_expired_cookie' },
      userId: 'old-user',
      obtainedAt: Date.now() - 100_000,
      expiresAt: Date.now() - 10_000,
    });

    process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=fresh_env_cookie; wdctx=v5fresh';
    const manager = new AuthManager(httpClient, storage);

    const status = await manager.getAuthStatus('allegrolokalnie.pl');
    expect(status.authenticated).toBe(true);
    expect(status.source).toBe('env');
    expect(status.isExpired).toBe(false);

    const hydrated = await manager.ensureAuthenticatedSession('allegrolokalnie.pl');
    expect(hydrated.userId).toBe('00000000-0000-0000-0000-000000000001');
    expect(await httpClient.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
      'fresh_env_cookie'
    );
  });

  it('rejects 302 login redirects, handles atomic storage concurrency, and invokes SessionRefreshProvider', async () => {
    const storage = new AuthStorage(authPath);
    await Promise.all([
      storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'k1' },
        userId: 'u1',
        obtainedAt: 1,
        expiresAt: Date.now() + 10_000,
      }),
      storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'k2' },
        userId: 'u2',
        obtainedAt: 2,
        expiresAt: Date.now() + 10_000,
      }),
    ]);
    const finalStored = await storage.getSession('allegrolokalnie.pl');
    expect(finalStored?.userId).toBe('u2');

    // Rejected redirect to /logowanie
    const redirectReq = vi.fn<HttpRequester>().mockResolvedValueOnce({
      statusCode: 302,
      headers: { location: 'https://allegrolokalnie.pl/logowanie' },
      body: '',
    });
    const manager1 = new AuthManager(createClient(redirectReq), new AuthStorage(path.join(tempDir, 'a1.json')));
    await expect(manager1.completeLogin('_ui_key=expired')).rejects.toThrow(LokalnieAuthError);

    // SessionRefreshProvider fallback
    const authedHtml = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');
    const refreshReq = vi.fn<HttpRequester>().mockResolvedValueOnce({
      statusCode: 200,
      headers: {},
      body: authedHtml,
    });
    const refreshProvider = {
      refreshSession: vi.fn(async () => '_ui_key=refreshed_cookie'),
    };
    const manager2 = new AuthManager(
      createClient(refreshReq, { sessionRefreshProvider: refreshProvider }),
      new AuthStorage(path.join(tempDir, 'a2.json'))
    );
    const refreshed = await manager2.ensureAuthenticatedSession('allegrolokalnie.pl');
    expect(refreshProvider.refreshSession).toHaveBeenCalledTimes(1);
    expect(refreshed.userId).toBe('00000000-0000-0000-0000-000000000001');
  });

  it('registers all 4 OLX-parity auth tools with MCP annotations and toolPrefix over InMemoryTransport', async () => {
    const authedHtml = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');
    const mockRequester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: authedHtml,
    });
    const httpClient = createClient(mockRequester);
    const storage = new AuthStorage(authPath);
    const authManager = new AuthManager(httpClient, storage);

    const server = new McpServer({ name: 'auth-test-server', version: '0.1.0' });
    registerAuthTools(server, authManager, { toolPrefix: 'al_' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'auth-test-client', version: '0.1.0' });
    await client.connect(clientTransport);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual([
        'al_login_start',
        'al_login_complete',
        'al_get_auth_status',
        'al_logout',
      ]);

      const startRes = await client.callTool({ name: 'al_login_start', arguments: {} });
      const startJson = JSON.parse((startRes.content as Array<{ text: string }>)[0]!.text) as {
        instructions: string;
      };
      expect(startJson.instructions).toContain('al_login_complete');

      const completeRes = await client.callTool({
        name: 'al_login_complete',
        arguments: { credential: '_ui_key=SFMyNTY.supersecret.token; wdctx=v5' },
      });
      expect(completeRes.isError).toBeFalsy();
      const rawCompleteText = (completeRes.content as Array<{ text: string }>)[0]!.text;
      expect(rawCompleteText).not.toContain('supersecret');
      expect(JSON.parse(rawCompleteText)).toMatchObject({
        authenticated: true,
        userId: '00000000-0000-0000-0000-000000000001',
        hasCsrfToken: true,
      });

      const statusRes = await client.callTool({ name: 'al_get_auth_status', arguments: {} });
      expect(JSON.parse((statusRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        authenticated: true,
        source: 'stored',
      });

      const logoutRes = await client.callTool({ name: 'al_logout', arguments: {} });
      expect(JSON.parse((logoutRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        cleared: true,
      });
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  describe('M2 Audit Regression Guards', () => {
    it('returns expired status cleanly when env remote verification hits auth error', async () => {
      process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=env-expired; wdctx=v5';
      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 401,
        headers: {},
        body: 'Unauthorized',
      });
      const http = createClient(req);
      const storage = new AuthStorage(authPath);
      const manager = new AuthManager(http, storage);

      const status = await manager.getAuthStatus('allegrolokalnie.pl', true);
      expect(status.authenticated).toBe(false);
      expect(status.isExpired).toBe(true);
      expect(status.remoteVerified).toBe(false);
      expect(status.source).toBe('env');
    });

    it('re-verifies when LOKALNIE_SESSION_COOKIE changes at runtime and recovers from null auth.json', async () => {
      await fs.writeFile(authPath, 'null', 'utf-8');
      const storage = new AuthStorage(authPath);
      expect(await storage.load()).toEqual({ version: 1, sessions: {} });

      const authedHtml = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');
      const anonHtml = await fs.readFile(
        path.join(FIXTURES_DIR, 'oferty-gpus-auctions.html'),
        'utf-8'
      );

      let cookieAtRequest = '';
      const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        const headers = opts.headers as Record<string, string> | undefined;
        cookieAtRequest = headers?.Cookie ?? '';
        if (cookieAtRequest.includes('first-env')) {
          return { statusCode: 200, headers: {}, body: authedHtml };
        }
        return { statusCode: 200, headers: {}, body: anonHtml };
      });

      const http = createClient(req);
      const manager = new AuthManager(http, storage);

      process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=first-env';
      const first = await manager.ensureAuthenticatedSession('allegrolokalnie.pl');
      expect(first.userId).toBe('00000000-0000-0000-0000-000000000001');
      expect(cookieAtRequest).toContain('first-env');

      // Mutate env cookie -> must NOT rely on previous cached verification
      process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=second-env';
      await expect(manager.ensureAuthenticatedSession('allegrolokalnie.pl')).rejects.toThrow(
        LokalnieAuthError
      );
      expect(cookieAtRequest).toContain('second-env');
      expect(req).toHaveBeenCalledTimes(2);
    });

    it('serializes concurrent getAuthStatus(verifyRemote=true) and logout without corrupting jar', async () => {
      const authedHtml = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');
      const req = vi.fn<HttpRequester>().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { statusCode: 200, headers: {}, body: authedHtml };
      });
      const http = createClient(req);
      const storage = new AuthStorage(authPath);
      const manager = new AuthManager(http, storage);

      await manager.completeLogin('_ui_key=SFMyNTY.concurrent.tok', 'allegrolokalnie.pl');

      const [statusAfter, logoutRes] = await Promise.all([
        manager.getAuthStatus('allegrolokalnie.pl', true),
        manager.logout('allegrolokalnie.pl'),
      ]);

      expect(statusAfter.authenticated).toBe(true);
      expect(logoutRes.cleared).toBe(true);
      const finalStatus = await manager.getAuthStatus('allegrolokalnie.pl', false);
      expect(finalStatus.authenticated).toBe(false);
    });
  });

  describe('node-html-parser Auth Extraction Regressions', () => {
    it('decodes HTML-encoded data-config entities once without double-decoding &amp;quot;', () => {
      const doubleQuotedAttrHtml = `<!DOCTYPE html><html data-config="{&quot;current_user&quot;:{&quot;id&quot;:&quot;user-&amp;quot;1&#39;&quot;,&quot;allegro_id&quot;:4242},&quot;user_token&quot;:&quot;tok-1&quot;}"><head><meta name="csrf-token" content="csrf&#39;token&amp;1"></head><body></body></html>`;
      const state = extractAuthStateFromHtml(doubleQuotedAttrHtml);

      expect(state.authenticated).toBe(true);
      expect(state.userId).toBe('user-&quot;1\'');
      expect(state.allegroId).toBe(4242);
      expect(state.hasUserToken).toBe(true);
      expect(state.csrfToken).toBe('csrf\'token&1');

      const singleQuotedAttrHtml = `<html data-config='{"current_user":{"id":"u-&amp;quot;2&#39;","allegro_id":7},"user_token":"tok-2"}'></html>`;
      const singleQuotedState = extractAuthStateFromHtml(singleQuotedAttrHtml);
      expect(singleQuotedState.authenticated).toBe(true);
      expect(singleQuotedState.userId).toBe('u-&quot;2\'');
      expect(singleQuotedState.allegroId).toBe(7);
      expect(singleQuotedState.hasUserToken).toBe(true);
    });

    it('produces identical auth state for partial <html data-config> fragments and full <!DOCTYPE html> documents', () => {
      const config = JSON.stringify({
        current_user: { id: 'partial-user-1', allegro_id: 98765 },
        user_token: 'tok-partial',
      });
      const partialHtml = `<html data-config='${config}'><head><meta name="csrf-token" content="csrf-abc"></head>`;
      const fullHtml = `<!DOCTYPE html><html lang="pl" data-config='${config}'><head><meta name="csrf-token" content="csrf-abc"></head><body><main>OK</main></body></html>`;

      const partialState = extractAuthStateFromHtml(partialHtml);
      const fullState = extractAuthStateFromHtml(fullHtml);

      expect(partialState).toEqual(fullState);
      expect(partialState).toEqual({
        authenticated: true,
        userId: 'partial-user-1',
        allegroId: 98765,
        csrfToken: 'csrf-abc',
        hasUserToken: true,
      });
    });

    it('handles empty HTML string safely in extractAuthStateFromHtml', () => {
      expect(extractAuthStateFromHtml('')).toEqual({
        authenticated: false,
        csrfToken: undefined,
        hasUserToken: false,
      });
    });
  });

  describe('Auth, WAF Propagation & CSRF Cache Resilience', () => {
    it('propagates LokalnieWafError from getAuthStatus(domain, true) without wiping verifiedUserIds or csrfTokens', async () => {
      const authedHtml = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');
      const wafResponse = {
        statusCode: 429,
        headers: {},
        body: '<html><iframe src="https://geo.captcha-delivery.com/allegrocaptcha"></iframe></html>',
      };

      // 1. Stored session branch
      const storedReq = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({ statusCode: 200, headers: {}, body: authedHtml })
        .mockResolvedValueOnce(wafResponse);
      const storedHttp = createClient(storedReq, { maxRetries: 0 });
      const storedStorage = new AuthStorage(authPath);
      const storedManager = new AuthManager(storedHttp, storedStorage);

      await storedManager.completeLogin('_ui_key=SFMyNTY.waf_stored_key', 'allegrolokalnie.pl');
      const genBeforeStored = storedManager.getSessionGeneration('allegrolokalnie.pl');
      expect(storedManager.getCachedCsrfToken('allegrolokalnie.pl')).toBe('REDACTED_CSRF_TOKEN');

      await expect(storedManager.getAuthStatus('allegrolokalnie.pl', true)).rejects.toThrow(
        LokalnieWafError
      );
      expect(storedManager.getSessionGeneration('allegrolokalnie.pl')).toBe(genBeforeStored);
      expect(storedManager.getCachedCsrfToken('allegrolokalnie.pl')).toBe('REDACTED_CSRF_TOKEN');

      // verify verifiedUserIds was NOT wiped (withAuthRetry / ensureAuthenticatedSession preserves userId)
      const storedStatus = await storedManager.getAuthStatus('allegrolokalnie.pl', false);
      expect(storedStatus).toMatchObject({
        authenticated: true,
        source: 'stored',
        userId: '00000000-0000-0000-0000-000000000001',
        hasCsrfToken: true,
      });
      expect(
        (storedManager as unknown as { verifiedUserIds: Map<string, string> }).verifiedUserIds.get(
          'allegrolokalnie.pl'
        )
      ).toBe('00000000-0000-0000-0000-000000000001');

      // 2. Env session branch
      process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=SFMyNTY.waf_env_key; wdctx=v5';
      const envReq = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({ statusCode: 200, headers: {}, body: authedHtml })
        .mockResolvedValueOnce(wafResponse);
      const envHttp = createClient(envReq, { maxRetries: 0 });
      const envManager = new AuthManager(envHttp, new AuthStorage(path.join(tempDir, 'env-waf.json')));

      const envInitial = await envManager.getAuthStatus('allegrolokalnie.pl', true);
      expect(envInitial.authenticated).toBe(true);
      const genBeforeEnv = envManager.getSessionGeneration('allegrolokalnie.pl');

      await expect(envManager.getAuthStatus('allegrolokalnie.pl', true)).rejects.toThrow(
        LokalnieWafError
      );
      expect(envManager.getSessionGeneration('allegrolokalnie.pl')).toBe(genBeforeEnv);
      expect(envManager.getCachedCsrfToken('allegrolokalnie.pl')).toBe('REDACTED_CSRF_TOKEN');

      const envAfterWaf = await envManager.getAuthStatus('allegrolokalnie.pl', false);
      expect(envAfterWaf).toMatchObject({
        authenticated: true,
        source: 'env',
        userId: '00000000-0000-0000-0000-000000000001',
        hasCsrfToken: true,
      });
    });

    it('preserves session on transient 5xx/network errors in getAuthStatus(domain, true) and gates env status on envMatchesVerified', async () => {
      const authedHtml = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');

      // 1. Stored session preserves state on 503 and ECONNRESET
      const storedReq = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({ statusCode: 200, headers: {}, body: authedHtml })
        .mockResolvedValueOnce({ statusCode: 503, headers: {}, body: 'Service Unavailable' })
        .mockRejectedValueOnce(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
      const storedHttp = createClient(storedReq, { maxRetries: 0 });
      const storedManager = new AuthManager(storedHttp, new AuthStorage(authPath));

      await storedManager.completeLogin('_ui_key=SFMyNTY.stored_5xx_key', 'allegrolokalnie.pl');
      const genBefore = storedManager.getSessionGeneration('allegrolokalnie.pl');

      for (const _attempt of [1, 2]) {
        const res = await storedManager.getAuthStatus('allegrolokalnie.pl', true);
        expect(res).toMatchObject({
          domain: 'allegrolokalnie.pl',
          authenticated: true,
          source: 'stored',
          isExpired: false,
          userId: '00000000-0000-0000-0000-000000000001',
          hasCsrfToken: true,
          remoteVerified: false,
        });
        expect(storedManager.getSessionGeneration('allegrolokalnie.pl')).toBe(genBefore);
        expect(storedManager.getCachedCsrfToken('allegrolokalnie.pl')).toBe('REDACTED_CSRF_TOKEN');
      }

      // 2. Env session: preserves verified state on 503 when env cookie matches,
      //    but NEVER leaks prior userId/hasCsrfToken when LOKALNIE_SESSION_COOKIE changed before 503
      process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=env_session_A; wdctx=wA';
      const envReq = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({ statusCode: 200, headers: {}, body: authedHtml })
        .mockResolvedValueOnce({ statusCode: 503, headers: {}, body: 'Service Unavailable' })
        .mockResolvedValueOnce({ statusCode: 503, headers: {}, body: 'Service Unavailable' })
        .mockRejectedValueOnce(Object.assign(new Error('network down'), { code: 'ETIMEDOUT' }));
      const envHttp = createClient(envReq, { maxRetries: 0 });
      const envManager = new AuthManager(envHttp, new AuthStorage(path.join(tempDir, 'env-5xx.json')));

      const verifiedEnv = await envManager.getAuthStatus('allegrolokalnie.pl', true);
      expect(verifiedEnv).toMatchObject({
        authenticated: true,
        source: 'env',
        userId: '00000000-0000-0000-0000-000000000001',
        hasCsrfToken: true,
        remoteVerified: true,
      });

      // Same env cookie + 503 -> envMatchesVerified is true
      const sameEnv503 = await envManager.getAuthStatus('allegrolokalnie.pl', true);
      expect(sameEnv503).toMatchObject({
        authenticated: true,
        source: 'env',
        isExpired: false,
        userId: '00000000-0000-0000-0000-000000000001',
        hasCsrfToken: true,
        remoteVerified: false,
      });

      // Update LOKALNIE_SESSION_COOKIE before 503 & ETIMEDOUT -> must NOT leak prior userId/hasCsrfToken
      process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=env_session_B; wdctx=wB';
      for (const _errKind of ['503', 'ETIMEDOUT']) {
        const changedEnvErr = await envManager.getAuthStatus('allegrolokalnie.pl', true);
        expect(changedEnvErr).toMatchObject({
          authenticated: false,
          source: 'env',
          isExpired: false,
          hasCsrfToken: false,
          cookieNames: ['_ui_key', 'wdctx'],
          remoteVerified: false,
        });
        expect(changedEnvErr.userId).toBeUndefined();
      }
    });

    it('restores prior jar cookies & userAgent on failed verifyRemote and uses replaceDomainCookies=true on env & stored branches', async () => {
      const authedHtml = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');
      const seenVerificationRequests: Array<{ cookie?: string; ua?: string }> = [];

      // 1. Stored branch
      const storedStorage = new AuthStorage(authPath);
      await storedStorage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'stored_ui_key', wdctx: 'stored_wdctx' },
        userId: '00000000-0000-0000-0000-000000000001',
        userAgent: 'Stored-UA/2.0',
        obtainedAt: Date.now() - 10_000,
        expiresAt: Date.now() + 600_000,
      });

      const storedReq = vi
        .fn<HttpRequester>()
        .mockImplementationOnce(async (opts) => {
          const headers = (opts.headers ?? {}) as Record<string, string>;
          seenVerificationRequests.push({ cookie: headers.Cookie, ua: headers['User-Agent'] });
          return { statusCode: 401, headers: {}, body: 'Unauthorized' };
        })
        .mockImplementationOnce(async (opts) => {
          const headers = (opts.headers ?? {}) as Record<string, string>;
          seenVerificationRequests.push({ cookie: headers.Cookie, ua: headers['User-Agent'] });
          return { statusCode: 200, headers: {}, body: authedHtml };
        });

      const storedHttp = createClient(storedReq, { maxRetries: 0 });
      await storedHttp.getCookieJar().setCookies('allegrolokalnie.pl', {
        _ui_key: 'prior_key',
        stale_extra: 'must_be_cleared_during_verify',
        _cmuid: 'prior_cmuid',
      });
      storedHttp.getCookieJar().setUserAgent('allegrolokalnie.pl', 'Prior-UA/1.0');

      const storedManager = new AuthManager(storedHttp, storedStorage);
      const storedFailStatus = await storedManager.getAuthStatus('allegrolokalnie.pl', true);
      expect(storedFailStatus.authenticated).toBe(false);
      expect(seenVerificationRequests[0]?.cookie).toBe(
        '_ui_key=stored_ui_key; wdctx=stored_wdctx'
      );
      expect(seenVerificationRequests[0]?.ua).toBe('Stored-UA/2.0');
      // Prior jar cookies & UA restored after failure
      expect(await storedHttp.getCookieJar().getCookiesSnapshot('allegrolokalnie.pl')).toEqual({
        _ui_key: 'prior_key',
        stale_extra: 'must_be_cleared_during_verify',
        _cmuid: 'prior_cmuid',
      });
      expect(storedHttp.getCookieJar().getUserAgent('allegrolokalnie.pl')).toBe('Prior-UA/1.0');

      // On success, replaceDomainCookies=true leaves only stored cookies (no stale_extra)
      const storedOkStatus = await storedManager.getAuthStatus('allegrolokalnie.pl', true);
      expect(storedOkStatus.authenticated).toBe(true);
      expect(await storedHttp.getCookieJar().getCookiesSnapshot('allegrolokalnie.pl')).toEqual({
        _ui_key: 'stored_ui_key',
        wdctx: 'stored_wdctx',
      });
      expect(storedHttp.getCookieJar().getUserAgent('allegrolokalnie.pl')).toBe('Stored-UA/2.0');

      // 2. Env branch (with curl User-Agent + without User-Agent)
      seenVerificationRequests.length = 0;
      const envReq = vi
        .fn<HttpRequester>()
        .mockImplementationOnce(async (opts) => {
          const headers = (opts.headers ?? {}) as Record<string, string>;
          seenVerificationRequests.push({ cookie: headers.Cookie, ua: headers['User-Agent'] });
          return { statusCode: 503, headers: {}, body: 'Unavailable' };
        })
        .mockImplementationOnce(async (opts) => {
          const headers = (opts.headers ?? {}) as Record<string, string>;
          seenVerificationRequests.push({ cookie: headers.Cookie, ua: headers['User-Agent'] });
          return { statusCode: 200, headers: {}, body: authedHtml };
        });

      const envHttp = createClient(envReq, { maxRetries: 0 });
      await envHttp.getCookieJar().setCookies('allegrolokalnie.pl', {
        _ui_key: 'prior_env_key',
        stale_env_extra: 'stale_val',
      });
      envHttp.getCookieJar().setUserAgent('allegrolokalnie.pl', 'Prior-Env-UA/1.0');

      process.env.LOKALNIE_SESSION_COOKIE = `curl 'https://allegrolokalnie.pl/' -H 'user-agent: Env-Curl-UA/3.0' -H 'cookie: _ui_key=env_key_1; wdctx=env_w1'`;
      const envManager = new AuthManager(envHttp, new AuthStorage(path.join(tempDir, 'env-jar.json')));

      const envFailStatus = await envManager.getAuthStatus('allegrolokalnie.pl', true);
      expect(envFailStatus.remoteVerified).toBe(false);
      expect(seenVerificationRequests[0]?.cookie).toBe('_ui_key=env_key_1; wdctx=env_w1');
      expect(seenVerificationRequests[0]?.ua).toBe('Env-Curl-UA/3.0');
      expect(await envHttp.getCookieJar().getCookiesSnapshot('allegrolokalnie.pl')).toEqual({
        _ui_key: 'prior_env_key',
        stale_env_extra: 'stale_val',
      });
      expect(envHttp.getCookieJar().getUserAgent('allegrolokalnie.pl')).toBe('Prior-Env-UA/1.0');

      const envOkStatus = await envManager.getAuthStatus('allegrolokalnie.pl', true);
      expect(envOkStatus.authenticated).toBe(true);
      expect(await envHttp.getCookieJar().getCookiesSnapshot('allegrolokalnie.pl')).toEqual({
        _ui_key: 'env_key_1',
        wdctx: 'env_w1',
      });
      expect(envHttp.getCookieJar().getUserAgent('allegrolokalnie.pl')).toBe('Env-Curl-UA/3.0');
    });

    it('never falls back to auth.json when LOKALNIE_SESSION_COOKIE is invalid or lacks _ui_key', async () => {
      const storage = new AuthStorage(authPath);
      await storage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.valid_stored_key', wdctx: 'stored_w' },
        csrfToken: 'stored_csrf',
        userId: 'stored-user-uuid',
        obtainedAt: Date.now() - 5_000,
        expiresAt: Date.now() + 600_000,
      });

      const req = vi.fn<HttpRequester>();
      const http = createClient(req, { maxRetries: 0 });
      const manager = new AuthManager(http, storage);

      const badEnvInputs = [
        'wdctx=only_wdctx; _cmuid=only_cmuid',
        'curl https://allegrolokalnie.pl/',
      ];

      for (const badEnv of badEnvInputs) {
        process.env.LOKALNIE_SESSION_COOKIE = badEnv;

        expect(await manager.isAuthenticatedHint('allegrolokalnie.pl')).toBe(false);

        for (const verifyRemote of [false, true]) {
          const status = await manager.getAuthStatus('allegrolokalnie.pl', verifyRemote);
          expect(status.authenticated).toBe(false);
          expect(status.source).toBe('env');
          expect(status.hasCsrfToken).toBe(false);
          expect(status.userId).toBeUndefined();
        }

        await expect(manager.ensureAuthenticatedSession('allegrolokalnie.pl')).rejects.toThrow(
          LokalnieAuthError
        );
      }

      expect(req).not.toHaveBeenCalled();
    });

    it('invalidates LokalnieAdapter anonCsrfCache across login, _ui_key rotation, and logout', async () => {
      const authedHtmlWithCsrf = await fs.readFile(
        path.join(FIXTURES_DIR, 'konto-obserwowane.html'),
        'utf-8'
      );
      const authedHtmlWithoutCsrf = authedHtmlWithCsrf.replace(
        /<meta\s+name=["']csrf-token["'][^>]*>/i,
        ''
      );

      let ofertyPhase = 'anon-1';
      const sentCsrfTokens: Array<string | undefined> = [];

      const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('/konto/oferty/obserwowane')) {
          return {
            statusCode: 200,
            headers: {},
            body: authedHtmlWithoutCsrf,
          };
        }
        if (url.endsWith('/oferty')) {
          return {
            statusCode: 200,
            headers: {},
            body: `<html data-config='{"current_user":{}}'><head><meta name="csrf-token" content="csrf-${ofertyPhase}"></head></html>`,
          };
        }
        if (url.includes('/api/additionaldata/offers')) {
          const headers = (opts.headers ?? {}) as Record<string, string>;
          sentCsrfTokens.push(headers['X-CSRF-Token']);
          const bodyJson = JSON.parse(String(opts.body ?? '{}')) as { offer_ids?: string[] };
          return {
            statusCode: 200,
            headers: {},
            body: JSON.stringify([{ id: bodyJson.offer_ids?.[0], item_id: 'test-offer-slug' }]),
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const http = createClient(req, { maxRetries: 0 });
      const storage = new AuthStorage(authPath);
      const manager = new AuthManager(http, storage);
      const adapter = new LokalnieAdapter({ httpClient: http, authManager: manager });

      // 1. Anonymous cache hit
      await adapter.resolveOfferUrl('11111111-1111-4111-8111-111111111111', 'allegrolokalnie.pl');
      await adapter.resolveOfferUrl('22222222-2222-4222-8222-222222222222', 'allegrolokalnie.pl');
      expect(sentCsrfTokens).toEqual(['csrf-anon-1', 'csrf-anon-1']);

      // 2. _ui_key cookie fingerprint change without AuthManager generation bump invalidates cache
      ofertyPhase = 'anon-rotated';
      await http.getCookieJar().setCookies('allegrolokalnie.pl', { _ui_key: 'anon_ui_key_v2' });
      await adapter.resolveOfferUrl('33333333-3333-4333-8333-333333333333', 'allegrolokalnie.pl');
      expect(sentCsrfTokens[2]).toBe('csrf-anon-rotated');

      // 3. Login bumps sessionGeneration & sets new _ui_key (even without csrf-token in konto HTML)
      ofertyPhase = 'authed-fallback';
      await manager.completeLogin('_ui_key=SFMyNTY.authed_session_1', 'allegrolokalnie.pl');
      await adapter.resolveOfferUrl('44444444-4444-4444-8444-444444444444', 'allegrolokalnie.pl');
      expect(sentCsrfTokens[3]).toBe('csrf-authed-fallback');

      // 4. Logout clears jar & bumps sessionGeneration -> must NOT reuse pre-login 'csrf-anon-1'
      ofertyPhase = 'post-logout';
      await manager.logout('allegrolokalnie.pl');
      await adapter.resolveOfferUrl('55555555-5555-4555-8555-555555555555', 'allegrolokalnie.pl');
      expect(sentCsrfTokens[4]).toBe('csrf-post-logout');

      // Cache remains bounded to at most 1 entry per domain
      const internalCache = (adapter as unknown as { anonCsrfCache: Map<string, string> })
        .anonCsrfCache;
      expect(internalCache.size).toBe(1);
    });
  });
});

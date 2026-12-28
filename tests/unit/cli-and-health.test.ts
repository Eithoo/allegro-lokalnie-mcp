import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionAlertNotifier } from '../../src/auth/alerts.js';
import { AuthManager } from '../../src/auth/manager.js';
import { ExecFileSessionRefreshProvider } from '../../src/auth/refresh-providers.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { LokalnieHttpClient, type HttpRequester } from '../../src/http/client.js';
import { formatHelpText, handleCliCommand, parseCliArgs, runCli } from '../../src/index.js';
import { createLokalnieMcpServer } from '../../src/server.js';
import { performHealthCheck, PROBE_TIMEOUT_MS } from '../../src/tools/health.tools.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('Milestone 6 — Diagnostics, Server Factory & Strict CLI', () => {
  const createdClients: LokalnieHttpClient[] = [];
  let tempDir: string;

  afterEach(async () => {
    delete process.env.LOKALNIE_TOOL_MODE;
    delete process.env.LOKALNIE_SESSION_COOKIE;
    delete process.env.LOKALNIE_PROXY_URL;
    delete process.env.LOKALNIE_ALLOW_LIVE_BIDDING;
    delete process.env.LOKALNIE_AUTH_REFRESH_CMD;
    delete process.env.LOKALNIE_AUTH_REFRESH_TIMEOUT_MS;
    delete process.env.LOKALNIE_AUTH_REFRESH_COOLDOWN_MS;
    delete process.env.LOKALNIE_ALERT_WEBHOOK_URL;
    delete process.env.LOKALNIE_EXPIRY_ALERT_HOURS;
    delete process.env.LOKALNIE_KEEPALIVE_INTERVAL_MS;
    delete process.env.LOKALNIE_AUTH_PATH;
    delete process.env.LOKALNIE_MIN_REQUEST_INTERVAL_MS;
    delete process.env.LOKALNIE_MAX_REQUESTS_PER_MINUTE;
    delete process.env.LOKALNIE_WAF_COOLDOWN_MS;
    while (createdClients.length > 0) {
      createdClients.pop()?.destroy();
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('strictly validates CLI flags (--help, --version, --check-health, --tool-mode, --domain, unknown flags)', async () => {
    expect(parseCliArgs(['--help']).help).toBe(true);
    expect(parseCliArgs(['-v']).version).toBe(true);
    expect(parseCliArgs(['--check-health', '--probe-network', '--tool-mode=basic'])).toMatchObject({
      checkHealth: true,
      probeNetwork: true,
      toolMode: 'basic',
    });

    const badMode = parseCliArgs(['--tool-mode', 'invalid_mode']);
    expect(badMode.validationErrors?.length).toBeGreaterThan(0);
    expect(await handleCliCommand(badMode)).toBe(1);

    const badDomain = parseCliArgs(['--domain', 'evil.example']);
    expect(badDomain.validationErrors?.length).toBeGreaterThan(0);
    expect(await handleCliCommand(badDomain)).toBe(1);

    const unknown = parseCliArgs(['--does-not-exist']);
    expect(unknown.unknownOptions).toEqual(['--does-not-exist']);
    expect(await handleCliCommand(unknown)).toBe(1);

    const positional = parseCliArgs(['unexpected-arg']);
    expect(positional.validationErrors?.length).toBeGreaterThan(0);
    expect(await handleCliCommand(positional)).toBe(1);

    expect(formatHelpText()).toContain('allegro-lokalnie-mcp');
    expect(await handleCliCommand(parseCliArgs(['--version']))).toBe(0);
  });

  it('resolves CLI --domain aliases to allegrolokalnie.pl and rejects empty or invalid domains', async () => {
    for (const alias of ['PL', 'Poland', 'lokalnie', 'www.allegrolokalnie.pl']) {
      const spaceSeparated = parseCliArgs(['--domain', alias]);
      expect(spaceSeparated.validationErrors).toBeUndefined();
      expect(spaceSeparated.domain).toBe('allegrolokalnie.pl');

      const equalsSeparated = parseCliArgs([`--domain=${alias}`]);
      expect(equalsSeparated.validationErrors).toBeUndefined();
      expect(equalsSeparated.domain).toBe('allegrolokalnie.pl');
    }

    for (const badArgs of [
      ['--domain', ''],
      ['--domain='],
      ['--domain', '   '],
      ['--domain=   '],
      ['--domain', 'evil.example'],
      ['--domain=evil.example'],
      ['--domain'],
    ]) {
      const parsed = parseCliArgs(badArgs);
      expect(parsed.validationErrors?.length).toBeGreaterThan(0);
      expect(await handleCliCommand(parsed)).toBe(1);
    }
  });

  it('treats expired stored sessions as unauthenticated in performHealthCheck and avoids mixing env metadata', async () => {
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-health-exp-'));
    const storage = new AuthStorage(path.join(tempDir, 'auth.json'));
    await storage.saveSession({
      domain: 'allegrolokalnie.pl',
      cookies: { _ui_key: 'SFMyNTY.expired.tok' },
      userId: 'stale-user-id',
      obtainedAt: Date.now() - 10_000,
      expiresAt: Date.now() - 1_000,
    });

    const expReport = await performHealthCheck({ authStorage: storage });
    expect(expReport.authStatus['allegrolokalnie.pl']?.authenticated).toBe(false);
    expect(expReport.authStatus['allegrolokalnie.pl']?.source).toBe('none');

    process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=SFMyNTY.env.tok';
    const envReport = await performHealthCheck({ authStorage: storage });
    expect(envReport.authStatus['allegrolokalnie.pl']).toEqual({
      authenticated: true,
      source: 'env',
    });
  });

  it('reports { authenticated: false, source: "env" } on malformed or _ui_key-less LOKALNIE_SESSION_COOKIE without falling back to auth.json', async () => {
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-health-env-precedence-'));
    const storage = new AuthStorage(path.join(tempDir, 'auth.json'));
    const now = Date.now();
    await storage.saveSession({
      domain: 'allegrolokalnie.pl',
      cookies: { _ui_key: 'SFMyNTY.valid-stored.tok' },
      userId: 'stored-user-123',
      obtainedAt: now - 1_000,
      verifiedAt: now - 1_000,
      expiresAt: now + 600_000,
    });

    for (const badEnvCookie of [
      'malformed cookie with spaces',
      'curl https://allegrolokalnie.pl',
      ';;;',
      'wdctx=only-aux-cookie; _cmuid=abc123',
    ]) {
      process.env.LOKALNIE_SESSION_COOKIE = badEnvCookie;
      const report = await performHealthCheck({ authStorage: storage });
      expect(report.authStatus['allegrolokalnie.pl']).toEqual({
        authenticated: false,
        source: 'env',
      });
    }
  });

  it('masks proxy credentials in performHealthCheck and detects WAF/probe degradation', async () => {
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-health-'));
    const storage = new AuthStorage(path.join(tempDir, 'auth.json'));

    const requester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: '<html>ok</html>',
    });
    const http = new LokalnieHttpClient({
      requester,
      proxyUrl: 'http://secretuser:supersecretpass@proxy.local:8080',
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
    });
    createdClients.push(http);

    const okReport = await performHealthCheck({
      probeNetwork: true,
      httpClient: http,
      authStorage: storage,
    });
    expect(okReport.status).toBe('ok');
    expect(okReport.proxyConfigured).toBe(true);
    expect(okReport.proxyUrl).toContain('***');
    expect(okReport.proxyUrl).not.toContain('supersecretpass');
    expect(okReport.probeResult?.success).toBe(true);

    // WAF challenge degrades health cleanly
    const wafRequester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 429,
      headers: {},
      body: 'allegrocaptcha',
    });
    const wafHttp = new LokalnieHttpClient({
      requester: wafRequester,
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
    });
    createdClients.push(wafHttp);

    const degradedReport = await performHealthCheck({
      probeNetwork: true,
      httpClient: wafHttp,
      authStorage: storage,
    });
    expect(degradedReport.status).toBe('degraded');
    expect(degradedReport.probeResult?.success).toBe(false);
    expect(degradedReport.wafStatus['allegrolokalnie.pl']?.blocked).toBe(true);
  });

  it('registers exact 4 tools in basic mode and exact 20 tools in full mode with check_health working', async () => {
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-srv-'));
    const authPath = path.join(tempDir, 'auth.json');

    const basicCtx = createLokalnieMcpServer({
      toolMode: 'basic',
      authFilePath: authPath,
    });
    const [bC, bS] = InMemoryTransport.createLinkedPair();
    const basicClient = new Client({ name: 'bc', version: '0.1.0' });
    await Promise.all([basicCtx.server.connect(bS), basicClient.connect(bC)]);
    try {
      const basicTools = await basicClient.listTools();
      expect(basicTools.tools.map((t) => t.name).sort()).toEqual([
        'discover_ending_auctions',
        'get_bidding_status',
        'get_listing_details',
        'search_listings_basic',
      ]);
    } finally {
      await basicClient.close().catch(() => undefined);
      await basicCtx.server.close().catch(() => undefined);
      basicCtx.destroy();
    }

    const fullCtx = createLokalnieMcpServer({
      toolMode: 'full',
      authFilePath: authPath,
    });
    const [fC, fS] = InMemoryTransport.createLinkedPair();
    const fullClient = new Client({ name: 'fc', version: '0.1.0' });
    await Promise.all([fullCtx.server.connect(fS), fullClient.connect(fC)]);
    try {
      const fullTools = await fullClient.listTools();
      expect(fullTools.tools).toHaveLength(20);
      expect(fullTools.tools.map((t) => t.name).sort()).toEqual([
        'add_favorite',
        'check_health',
        'discover_ending_auctions',
        'get_auth_status',
        'get_bidding_status',
        'get_listing_details',
        'get_seller_listings',
        'get_similar_listings',
        'list_favorites',
        'list_my_bids',
        'list_saved_searches',
        'login_complete',
        'login_start',
        'logout',
        'place_bid',
        'remove_favorite',
        'remove_saved_search',
        'search_listings',
        'search_listings_basic',
        'suggest_locations_and_categories',
      ]);

      const healthRes = await fullClient.callTool({ name: 'check_health', arguments: {} });
      const parsedHealth = JSON.parse((healthRes.content as Array<{ text: string }>)[0]!.text) as {
        status: string;
        toolMode: string;
      };
      expect(parsedHealth.status).toBe('ok');
      expect(parsedHealth.toolMode).toBe('full');
    } finally {
      await fullClient.close().catch(() => undefined);
      await fullCtx.server.close().catch(() => undefined);
      fullCtx.destroy();
    }
  });

  it('documents all 6 session-resilience env vars in formatHelpText() and reports non-secret autoRefresh summary in performHealthCheck()', async () => {
    const help = formatHelpText();
    expect(help).toContain('LOKALNIE_AUTH_REFRESH_CMD');
    expect(help).toContain('LOKALNIE_AUTH_REFRESH_TIMEOUT_MS');
    expect(help).toContain('LOKALNIE_AUTH_REFRESH_COOLDOWN_MS');
    expect(help).toContain('LOKALNIE_ALERT_WEBHOOK_URL');
    expect(help).toContain('LOKALNIE_EXPIRY_ALERT_HOURS');
    expect(help).toContain('LOKALNIE_KEEPALIVE_INTERVAL_MS');
    expect(help).toContain('LOKALNIE_MIN_REQUEST_INTERVAL_MS');
    expect(help).toContain('LOKALNIE_MAX_REQUESTS_PER_MINUTE');
    expect(help).toContain('LOKALNIE_WAF_COOLDOWN_MS');

    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-health-ar-'));
    const storage = new AuthStorage(path.join(tempDir, 'auth.json'));
    const cooldownUntil = Date.now() + 1_200_000;
    await storage.saveAutoRefreshState('allegrolokalnie.pl', {
      cooldownUntil,
      lastAttemptAt: Date.now() - 1_000,
      lastError: 'Upstream rejected _ui_key=SFMyNTY.health_leak_secret',
      requiresManualIntervention: true,
    });

    const cmdProvider = new ExecFileSessionRefreshProvider({
      commandSpec: '/usr/local/bin/refresh-session',
      executor: vi.fn(async () => ({ stdout: '', stderr: '' })),
    });
    const cmdHttp = new LokalnieHttpClient({
      requester: vi.fn<HttpRequester>(),
      sessionRefreshProvider: cmdProvider,
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
    });
    createdClients.push(cmdHttp);

    const notifier = new SessionAlertNotifier({
      webhookUrl: 'https://hooks.example.com/session-alerts?token=super_secret_token#frag',
    });
    const authManager = new AuthManager(cmdHttp, { storage, alertNotifier: notifier });
    authManager.startKeepAlive(900_000, 'allegrolokalnie.pl');

    try {
      const report = await performHealthCheck({
        httpClient: cmdHttp,
        authStorage: storage,
        authManager,
        alertNotifier: notifier,
      });

      expect(report.autoRefresh).toEqual({
        configuredMode: 'cmd',
        webhookConfigured: true,
        webhookUrl: 'https://hooks.example.com/***',
        keepAliveEnabled: true,
        cooldownActive: true,
        cooldownUntil: new Date(cooldownUntil).toISOString(),
        requiresManualIntervention: true,
        lastError: expect.not.stringContaining('health_leak_secret'),
      });
      expect(report.autoRefresh.lastError).toContain('_ui_key=***');
      expect(JSON.stringify(report.autoRefresh)).not.toContain('super_secret_token');
    } finally {
      authManager.stopKeepAlive();
    }
  });

  it('reports per-domain rateLimit state and enriched wafStatus with clean probe_network recovery', async () => {
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-health-waf-'));
    const storage = new AuthStorage(path.join(tempDir, 'auth.json'));

    const requester = vi
      .fn<HttpRequester>()
      .mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '40' },
        body: '<html>allegrocaptcha</html>',
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        headers: {},
        body: '<html>recovered ok</html>',
      });

    const http = new LokalnieHttpClient({
      requester,
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
      maxRequestsPerMinute: 25,
    });
    createdClients.push(http);

    // First probe trips WAF and populates enriched wafStatus + rateLimit
    const degraded = await performHealthCheck({
      probeNetwork: true,
      httpClient: http,
      authStorage: storage,
    });
    expect(degraded.status).toBe('degraded');
    expect(degraded.wafStatus['allegrolokalnie.pl']).toMatchObject({
      domain: 'allegrolokalnie.pl',
      blocked: true,
      strikeCount: 1,
      lastStatusCode: 429,
      lastMarker: 'allegrocaptcha',
      lastRetryAfterSource: 'header',
      lastUpstreamRetryAfter: '40',
    });
    expect(degraded.wafStatus['allegrolokalnie.pl']?.lastBlockedAt).toBeDefined();
    expect(degraded.rateLimit['allegrolokalnie.pl']).toEqual({
      domain: 'allegrolokalnie.pl',
      minRequestIntervalMs: 0,
      maxRequestsPerMinute: 25,
      recentRequestsInWindow: 1,
      queuedRequests: 0,
    });

    // Clean bypassWafCheck probe clears cooldown and restores status='ok'
    const recovered = await performHealthCheck({
      probeNetwork: true,
      httpClient: http,
      authStorage: storage,
    });
    expect(recovered.status).toBe('ok');
    expect(recovered.probeResult?.success).toBe(true);
    expect(recovered.wafStatus['allegrolokalnie.pl']).toEqual({
      domain: 'allegrolokalnie.pl',
      blocked: false,
    });
    expect(recovered.rateLimit['allegrolokalnie.pl']).toMatchObject({
      recentRequestsInWindow: 2,
      queuedRequests: 0,
    });
  });

  it('prevents unhandled rejection when probe_network times out before the underlying request rejects', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-health-timeout-'));
      const storage = new AuthStorage(path.join(tempDir, 'auth.json'));

      let resolveStarted!: () => void;
      const probeStarted = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });
      let rejectProbe!: (err: Error) => void;
      const requester = vi.fn<HttpRequester>().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectProbe = reject;
            resolveStarted();
          })
      );
      const http = new LokalnieHttpClient({
        requester,
        baseRetryDelayMs: 0,
        minRequestIntervalMs: 0,
      });
      createdClients.push(http);

      const reportPromise = performHealthCheck({
        probeNetwork: true,
        httpClient: http,
        authStorage: storage,
      });

      await probeStarted;
      await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
      const report = await reportPromise;
      expect(report.status).toBe('degraded');
      expect(report.probeResult?.success).toBe(false);
      expect(report.probeResult?.error).toMatch(/timed out/i);

      // Underlying probe rejects AFTER Promise.race already settled on timeout
      rejectProbe(new Error('late socket error'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });

  it('aborts AbortSignal on probe_network timeout so queued and in-flight requests cancel cleanly', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-health-abort-'));
      const storage = new AuthStorage(path.join(tempDir, 'auth.json'));
      vi.spyOn(storage, 'load').mockResolvedValue({ version: 1, sessions: {} });

      // Part A: Queued request in pacing sleep is cancelled before requester() is ever invoked
      const queuedRequester = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {},
        body: '<html>ok</html>',
      });
      const queuedHttp = new LokalnieHttpClient({
        requester: queuedRequester,
        baseRetryDelayMs: 0,
        minRequestIntervalMs: 60_000,
      });
      createdClients.push(queuedHttp);

      // Seed pacing timestamp so next request waits ~60s in runWithPacing
      await queuedHttp.requestText({ url: 'https://allegrolokalnie.pl/oferty', domain: 'allegrolokalnie.pl' });
      expect(queuedRequester).toHaveBeenCalledTimes(1);

      const queuedProbePromise = performHealthCheck({
        probeNetwork: true,
        httpClient: queuedHttp,
        authStorage: storage,
      });

      // Flush microtasks so authStorage.load() resolves and probeTimer + pacing sleep are registered
      await new Promise((resolve) => setImmediate(resolve));
      expect(queuedHttp.getRateLimitStatus('allegrolokalnie.pl').queuedRequests).toBe(1);

      await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
      const queuedReport = await queuedProbePromise;
      expect(queuedReport.status).toBe('degraded');
      expect(queuedReport.probeResult?.success).toBe(false);
      expect(queuedReport.probeResult?.error).toMatch(/timed out/i);
      expect(queuedRequester).toHaveBeenCalledTimes(1);
      expect(queuedHttp.getRateLimitStatus('allegrolokalnie.pl').queuedRequests).toBe(0);

      // Part B: In-flight request receives AbortSignal and observes signal.aborted === true on timeout
      let observedSignal: AbortSignal | undefined;
      let resolveInFlightStarted!: () => void;
      const inFlightStarted = new Promise<void>((resolve) => {
        resolveInFlightStarted = resolve;
      });
      const inFlightRequester = vi.fn<HttpRequester>().mockImplementation(
        (opts) =>
          new Promise(() => {
            observedSignal = opts.signal as AbortSignal | undefined;
            resolveInFlightStarted();
          })
      );
      const inFlightHttp = new LokalnieHttpClient({
        requester: inFlightRequester,
        baseRetryDelayMs: 0,
        minRequestIntervalMs: 0,
      });
      createdClients.push(inFlightHttp);

      const inFlightPromise = performHealthCheck({
        probeNetwork: true,
        httpClient: inFlightHttp,
        authStorage: storage,
      });

      await inFlightStarted;
      expect(observedSignal).toBeDefined();
      expect(observedSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
      const inFlightReport = await inFlightPromise;
      expect(inFlightReport.status).toBe('degraded');
      expect(observedSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('executes runCli --check-health with resolved domain aliases and returns exit 0 on ok, 1 on degraded or invalid --domain', async () => {
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-cli-health-'));
    process.env.LOKALNIE_AUTH_PATH = path.join(tempDir, 'auth.json');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const okPl = await runCli(['--check-health', '--domain=PL', '--tool-mode=basic']);
      expect(okPl).toBe(0);
      const plReport = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as {
        status: string;
        toolMode: string;
      };
      expect(plReport.status).toBe('ok');
      expect(plReport.toolMode).toBe('basic');

      const okPoland = await runCli(['--check-health', '--domain', 'Poland']);
      expect(okPoland).toBe(0);

      for (const badArgs of [
        ['--check-health', '--domain='],
        ['--check-health', '--domain', ''],
        ['--check-health', '--domain'],
        ['--domain', '--help'],
      ]) {
        expect(await runCli(badArgs)).toBe(1);
      }

      const reqSpy = vi
        .spyOn(LokalnieHttpClient.prototype, 'requestText')
        .mockRejectedValueOnce(new Error('simulated probe failure'));
      try {
        const degradedExit = await runCli(['--check-health', '--probe-network', '--domain=PL']);
        expect(degradedExit).toBe(1);
        const degradedReport = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as {
          status: string;
          probeResult?: { success: boolean; domain: string };
        };
        expect(degradedReport.status).toBe('degraded');
        expect(degradedReport.probeResult).toMatchObject({
          success: false,
          domain: 'allegrolokalnie.pl',
        });
      } finally {
        reqSpy.mockRestore();
      }
    } finally {
      logSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });
});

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
import { formatHelpText, handleCliCommand, parseCliArgs } from '../../src/index.js';
import { createLokalnieMcpServer } from '../../src/server.js';
import { performHealthCheck } from '../../src/tools/health.tools.js';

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
        webhookUrl: 'https://hooks.example.com/session-alerts',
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
});

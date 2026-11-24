import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LokalnieAdapter } from '../../src/adapters/lokalnie.js';
import { AuthManager } from '../../src/auth/manager.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { AuctionsService } from '../../src/features/auctions.js';
import { LokalnieHttpClient, type HttpRequester } from '../../src/http/client.js';
import { LokalnieApiError } from '../../src/http/errors.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

describe('Milestone 7 — Concurrency, Pooling <= 2 & Idempotency Guards', () => {
  let server: http.Server;
  let serverPort: number;
  let activeConnections = 0;
  let peakConnections = 0;
  const originalEnv = { ...process.env };
  const clients: LokalnieHttpClient[] = [];
  let tempDir: string;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      activeConnections += 1;
      peakConnections = Math.max(peakConnections, activeConnections);
      setTimeout(() => {
        activeConnections -= 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }, 25);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    serverPort = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    while (clients.length > 0) {
      clients.pop()?.destroy();
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('bounds concurrent sockets to <= 2 against a real local HTTP server without leaks', async () => {
    activeConnections = 0;
    peakConnections = 0;

    const httpClient = new LokalnieHttpClient({
      maxSockets: 2,
      minRequestIntervalMs: 0,
      baseRetryDelayMs: 0,
    });
    clients.push(httpClient);

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        httpClient.requestJson<{ ok: boolean }>({
          url: `http://127.0.0.1:${serverPort}/test`,
          skipCookies: true,
        })
      )
    );

    expect(results).toHaveLength(8);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(peakConnections).toBeLessThanOrEqual(2);
    expect(activeConnections).toBe(0);
  });

  it('never retries POST/PUT/DELETE on transient errors even when maxRetries is explicitly > 0', async () => {
    for (const method of ['POST', 'PUT', 'DELETE'] as const) {
      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 503,
        headers: {},
        body: 'unavailable',
      });
      const httpClient = new LokalnieHttpClient({
        requester: req,
        maxRetries: 3,
        baseRetryDelayMs: 0,
        minRequestIntervalMs: 0,
      });
      clients.push(httpClient);

      await expect(
        httpClient.requestText({
          url: 'https://allegrolokalnie.pl/api/offers/biddings/1',
          method,
          maxRetries: 3,
          json: { price_cents: 1000 },
        })
      ).rejects.toThrow(LokalnieApiError);

      expect(req).toHaveBeenCalledTimes(1);
    }
  });

  it('deduplicates concurrent in-flight live place_bid calls with identical idempotency_key to 1 PUT', async () => {
    const authedOffer = await fs.readFile(path.join(FIXTURES_DIR, 'oferta-auction-authed.html'), 'utf-8');
    const biddingApiJson = await fs.readFile(path.join(FIXTURES_DIR, 'api-bidding-active.json'), 'utf-8');
    const kontoObs = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');

    let putCount = 0;
    const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 200, headers: {}, body: kontoObs };
      }
      if (url.includes('/oferta/')) {
        return { statusCode: 200, headers: {}, body: authedOffer };
      }
      if (url.includes('/api/offers/biddings/')) {
        if (opts.method === 'PUT') {
          putCount += 1;
          await new Promise((r) => setTimeout(r, 25));
          return { statusCode: 200, headers: {}, body: JSON.stringify({ ok: true }) };
        }
        return { statusCode: 200, headers: {}, body: biddingApiJson };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalnie-conc-'));
    const httpClient = new LokalnieHttpClient({
      requester: req,
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
    });
    clients.push(httpClient);
    const storage = new AuthStorage(path.join(tempDir, 'auth.json'));
    const auth = new AuthManager(httpClient, storage);
    await auth.completeLogin('_ui_key=SFMyNTY.conc.tok', 'allegrolokalnie.pl');

    const adapter = new LokalnieAdapter({ httpClient, authManager: auth });
    const service = new AuctionsService({
      adapter,
      httpClient,
      authManager: auth,
      now: () => Date.parse('2026-11-29T14:00:00Z'),
    });

    process.env.LOKALNIE_ALLOW_LIVE_BIDDING = 'true';
    const [res1, res2] = await Promise.all([
      service.placeBid({
        listingId: 'sapphire-hd-7850',
        maxPriceLimitPln: 50,
        dryRun: false,
        idempotencyKey: 'concurrent-bid-1',
      }),
      service.placeBid({
        listingId: 'sapphire-hd-7850',
        maxPriceLimitPln: 50,
        dryRun: false,
        idempotencyKey: 'concurrent-bid-1',
      }),
    ]);

    expect(putCount).toBe(1);
    expect(res1.placed).toBe(true);
    expect(res2.deduplicated).toBe(true);
  });

  it('serializes concurrent AuthStorage saves safely without corrupting JSON', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalnie-store-'));
    const authPath = path.join(tempDir, 'auth.json');
    const storage = new AuthStorage(authPath);

    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        storage.saveSession({
          domain: 'allegrolokalnie.pl',
          cookies: { _ui_key: `SFMyNTY.token-${idx}.sig` },
          userId: `00000000-0000-0000-0000-00000000000${idx}`,
          obtainedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        })
      )
    );

    const loaded = await storage.load();
    expect(loaded.version).toBe(1);
    expect(loaded.sessions['allegrolokalnie.pl']?.cookies._ui_key).toMatch(/^SFMyNTY\.token-\d\.sig$/);
  });
});

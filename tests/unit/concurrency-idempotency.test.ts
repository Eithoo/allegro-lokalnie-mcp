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

  it('deduplicates concurrent placeBid calls targeting the same auction via slug/URL vs canonical UUID to 1 PUT', async () => {
    const authedOffer = await fs.readFile(path.join(FIXTURES_DIR, 'oferta-auction-authed.html'), 'utf-8');
    const biddingApiJson = await fs.readFile(path.join(FIXTURES_DIR, 'api-bidding-active.json'), 'utf-8');
    const kontoObs = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');

    const offerUuid = '2e489c05-922d-4ebb-a0c8-6f6dcdf466d7';
    const offerSlug = 'karta-graficzna-sapphire-hd-7850-1gb-j4i';
    const offerUrl = `https://allegrolokalnie.pl/oferta/${offerSlug}`;

    let putCount = 0;
    const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 200, headers: {}, body: kontoObs };
      }
      if (url.includes('/api/additionaldata/offers')) {
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify([{ offer_id: offerUuid, item_id: offerSlug }]),
        };
      }
      if (url.includes(`/oferta/${offerSlug}`)) {
        return { statusCode: 200, headers: {}, body: authedOffer };
      }
      if (url.includes(`/api/offers/biddings/${offerUuid}`)) {
        if (opts.method === 'PUT') {
          putCount += 1;
          await new Promise((r) => setTimeout(r, 35));
          return { statusCode: 200, headers: {}, body: JSON.stringify({ ok: true }) };
        }
        return { statusCode: 200, headers: {}, body: biddingApiJson };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalnie-conc-alias-'));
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

    // Case A: URL/slug + canonical UUID concurrently with same idempotencyKey
    const [urlRes, uuidRes] = await Promise.all([
      service.placeBid({
        listingId: offerUrl,
        maxPriceLimitPln: 50,
        dryRun: false,
        idempotencyKey: 'alias-idem-1',
      }),
      service.placeBid({
        listingId: offerUuid,
        maxPriceLimitPln: 50,
        dryRun: false,
        idempotencyKey: 'alias-idem-1',
      }),
    ]);

    expect(putCount).toBe(1);
    expect([urlRes, uuidRes].filter((r) => r.placed && !r.deduplicated)).toHaveLength(1);
    expect([urlRes, uuidRes].filter((r) => r.deduplicated === true)).toHaveLength(1);

    // Case B: canonical UUID first + bare slug second concurrently with a fresh idempotencyKey
    putCount = 0;
    const [uuidFirst, slugSecond] = await Promise.all([
      service.placeBid({
        listingId: offerUuid,
        maxPriceLimitPln: 50,
        dryRun: false,
        idempotencyKey: 'alias-idem-2',
      }),
      service.placeBid({
        listingId: offerSlug,
        maxPriceLimitPln: 50,
        dryRun: false,
        idempotencyKey: 'alias-idem-2',
      }),
    ]);

    expect(putCount).toBe(1);
    expect(uuidFirst.placed).toBe(true);
    expect(uuidFirst.deduplicated).toBeUndefined();
    expect(slugSecond.deduplicated).toBe(true);
  });

  it('cleans up both requestFlightKey and registeredCanonicalKey in inFlightBids when concurrent slug-vs-UUID placeBid fails validation or PUT 500, allowing retry', async () => {
    const authedOffer = await fs.readFile(path.join(FIXTURES_DIR, 'oferta-auction-authed.html'), 'utf-8');
    const biddingApiJson = await fs.readFile(path.join(FIXTURES_DIR, 'api-bidding-active.json'), 'utf-8');
    const kontoObs = await fs.readFile(path.join(FIXTURES_DIR, 'konto-obserwowane.html'), 'utf-8');

    const offerUuid = '2e489c05-922d-4ebb-a0c8-6f6dcdf466d7';
    const offerSlug = 'karta-graficzna-sapphire-hd-7850-1gb-j4i';

    let failNextPut = true;
    let putCount = 0;
    const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 200, headers: {}, body: kontoObs };
      }
      if (url.includes('/api/additionaldata/offers')) {
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify([{ offer_id: offerUuid, item_id: offerSlug }]),
        };
      }
      if (url.includes(`/oferta/${offerSlug}`)) {
        await new Promise((r) => setTimeout(r, 15));
        return { statusCode: 200, headers: {}, body: authedOffer };
      }
      if (url.includes(`/api/offers/biddings/${offerUuid}`)) {
        if (opts.method === 'PUT') {
          putCount += 1;
          await new Promise((r) => setTimeout(r, 30));
          if (failNextPut) {
            return { statusCode: 500, headers: {}, body: 'Internal Server Error' };
          }
          return { statusCode: 200, headers: {}, body: JSON.stringify({ ok: true }) };
        }
        return { statusCode: 200, headers: {}, body: biddingApiJson };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalnie-conc-fail-'));
    const httpClient = new LokalnieHttpClient({
      requester: req,
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
    });
    clients.push(httpClient);
    const storage = new AuthStorage(path.join(tempDir, 'auth.json'));
    const auth = new AuthManager(httpClient, storage);
    await auth.completeLogin('_ui_key=SFMyNTY.conc.fail.tok', 'allegrolokalnie.pl');

    const adapter = new LokalnieAdapter({ httpClient, authManager: auth });
    const service = new AuctionsService({
      adapter,
      httpClient,
      authManager: auth,
      now: () => Date.parse('2026-11-29T14:00:00Z'),
    });

    process.env.LOKALNIE_ALLOW_LIVE_BIDDING = 'true';
    const internalInFlight = (service as unknown as { inFlightBids: Map<string, Promise<unknown>> })
      .inFlightBids;

    // 1. Concurrent slug (#1) + UUID (#2) where #1 fails PUT 500
    const p1 = service.placeBid({
      listingId: offerSlug,
      maxPriceLimitPln: 50,
      dryRun: false,
      idempotencyKey: 'retry-after-500',
    });
    await new Promise((r) => setTimeout(r, 20));
    const p2 = service.placeBid({
      listingId: offerUuid,
      maxPriceLimitPln: 50,
      dryRun: false,
      idempotencyKey: 'retry-after-500',
    });

    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    expect(putCount).toBe(1);
    expect(internalInFlight.size).toBe(0);

    // Retry #3 with the same idempotencyKey succeeds cleanly
    failNextPut = false;
    const retryAfter500 = await service.placeBid({
      listingId: offerUuid,
      maxPriceLimitPln: 50,
      dryRun: false,
      idempotencyKey: 'retry-after-500',
    });
    expect(retryAfter500.placed).toBe(true);
    expect(retryAfter500.deduplicated).toBeUndefined();
    expect(putCount).toBe(2);
    expect(internalInFlight.size).toBe(0);

    // 2. Concurrent UUID (#1) failing BID_TOO_LOW validation + slug (#2) awaiting canonicalInFlight
    const v1 = service.placeBid({
      listingId: offerUuid,
      bidAmountPln: 1,
      maxPriceLimitPln: 50,
      dryRun: false,
      idempotencyKey: 'retry-after-low-bid',
    });
    const v2 = service.placeBid({
      listingId: offerSlug,
      bidAmountPln: 1,
      maxPriceLimitPln: 50,
      dryRun: false,
      idempotencyKey: 'retry-after-low-bid',
    });

    const [vr1, vr2] = await Promise.allSettled([v1, v2]);
    expect(vr1.status).toBe('rejected');
    expect(vr2.status).toBe('rejected');
    expect(putCount).toBe(2);
    expect(internalInFlight.size).toBe(0);

    // Retry #3 with valid bid succeeds cleanly
    const retryAfterVal = await service.placeBid({
      listingId: offerSlug,
      maxPriceLimitPln: 50,
      dryRun: false,
      idempotencyKey: 'retry-after-low-bid',
    });
    expect(retryAfterVal.placed).toBe(true);
    expect(putCount).toBe(3);
    expect(internalInFlight.size).toBe(0);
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

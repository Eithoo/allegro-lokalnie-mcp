import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LokalnieAdapter } from '../../src/adapters/lokalnie.js';
import { AuthManager } from '../../src/auth/manager.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { AuctionsService } from '../../src/features/auctions.js';
import { LokalnieHttpClient, type HttpRequester } from '../../src/http/client.js';
import { LokalnieApiError, LokalnieAuthError, LokalnieError, LokalnieWafError } from '../../src/http/errors.js';
import { registerAuctionTools } from '../../src/tools/auctions.tools.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

async function readFixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES_DIR, name), 'utf-8');
}

describe('Milestone 4 — AuctionsService, Bidding Guardrails & Account Parsers', () => {
  const originalEnv = { ...process.env };
  const createdClients: LokalnieHttpClient[] = [];
  let tempDir: string;

  const createService = async (
    requester: HttpRequester,
    fixedNowMs: number = Date.parse('2026-11-29T21:00:00Z')
  ) => {
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-auctions-'));
    const http = new LokalnieHttpClient({
      requester,
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
    });
    createdClients.push(http);
    const storage = new AuthStorage(path.join(tempDir, 'auth.json'));
    const auth = new AuthManager(http, storage);
    const adapter = new LokalnieAdapter({ httpClient: http, authManager: auth });
    const service = new AuctionsService({
      adapter,
      httpClient: http,
      authManager: auth,
      now: () => fixedNowMs,
    });
    return { http, storage, auth, adapter, service };
  };

  beforeEach(() => {
    delete process.env.LOKALNIE_SESSION_COOKIE;
    delete process.env.LOKALNIE_ALLOW_LIVE_BIDDING;
    delete process.env.LOKALNIE_MAX_BID_PLN;
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    while (createdClients.length > 0) {
      createdClients.pop()?.destroy();
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('discovers ending auctions sorted ascending and drops already-ended auctions cleanly', async () => {
    const gpuHtml = await readFixture('oferty-gpus-auctions.html');
    const requester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: gpuHtml,
    });

    // Fix clock near first fixture ending times (Nov 29, 2026 ~21:30Z -> within 120 mins)
    const nowMs = Date.parse('2026-11-29T20:00:00.000Z');
    const { service } = await createService(requester, nowMs);

    const res = await service.discoverEndingAuctions({
      category: 'gpus',
      maxMinutesLeft: 180,
      maxPages: 1,
      limit: 10,
    });

    expect(res.pagesSwept).toBe(1);
    expect(res.totalScanned).toBe(60);
    expect(res.listings.length).toBeGreaterThan(0);
    for (const item of res.listings) {
      expect(item.endingInSeconds).toBeGreaterThan(0);
      expect(item.endingInSeconds).toBeLessThanOrEqual(180 * 60);
    }
    const seconds = res.listings.map((l) => l.endingInSeconds!);
    expect(seconds).toEqual([...seconds].sort((a, b) => a - b));
  });

  it('works zero-auth for getBiddingStatus via SSR fallback and upgrades when authenticated', async () => {
    const anonOffer = await readFixture('oferta-auction-active.html');
    const authedOffer = await readFixture('oferta-auction-authed.html');
    const biddingApiJson = await readFixture('api-bidding-active.json');
    const buyNowOffer = await readFixture('oferta-buy-now.html');
    const kontoObs = await readFixture('konto-obserwowane.html');

    let isAuthed = false;
    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 200, headers: {}, body: kontoObs };
      }
      if (url.includes('/oferta/acer-predator')) {
        return { statusCode: 200, headers: {}, body: isAuthed ? authedOffer : anonOffer };
      }
      if (url.includes('/oferta/lenovo-thinkpad')) {
        return { statusCode: 200, headers: {}, body: buyNowOffer };
      }
      if (url.includes('/api/offers/biddings/')) {
        return { statusCode: 200, headers: {}, body: biddingApiJson };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const { service, auth } = await createService(requester, Date.parse('2026-11-29T14:00:00Z'));

    // 1. Anonymous SSR fallback
    const anonStatus = await service.getBiddingStatus('acer-predator-gamingowy-od-1-zl');
    expect(anonStatus.source).toBe('anonymous_ssr');
    expect(anonStatus.biddersCount).toBe(2);
    expect(anonStatus.bidsCount).toBe(2);
    expect(anonStatus.minimalNextBidCents).toBe(anonStatus.currentPriceCents + 100);

    // 2. Non-bidding offer guard (never hits /api/offers/biddings/...)
    await expect(
      service.getBiddingStatus('lenovo-thinkpad-t450s-14-hd-i55200u-12gb-ram-sd-256gb')
    ).rejects.toThrow(LokalnieError);

    // 3. Authenticated upgrade
    isAuthed = true;
    await auth.completeLogin('_ui_key=SFMyNTY.authed.token', 'allegrolokalnie.pl');
    const authedStatus = await service.getBiddingStatus('acer-predator-gamingowy-od-1-zl');
    expect(authedStatus.source).toBe('authenticated_api');
    expect(authedStatus.currentPriceCents).toBe(1000);
    expect(authedStatus.minimalNextBidCents).toBe(1100);
    expect(authedStatus.isWinning).toBe(false);
  });

  it('enforces all 6 place_bid guardrails, idempotency_key deduplication, and WAF propagation', async () => {
    const authedOffer = await readFixture('oferta-auction-authed.html');
    const biddingApiJson = await readFixture('api-bidding-active.json');
    const kontoObs = await readFixture('konto-obserwowane.html');

    let putCalls = 0;
    let simulateWaf = false;
    let leaderIdOverride = '9d93b356-a784-4bf8-bdd0-1dd2379fd669';

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (simulateWaf) {
        return { statusCode: 429, headers: {}, body: 'allegrocaptcha challenge' };
      }
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 200, headers: {}, body: kontoObs };
      }
      if (url.includes('/oferta/')) {
        return { statusCode: 200, headers: {}, body: authedOffer };
      }
      if (url.includes('/api/offers/biddings/')) {
        if (opts.method === 'PUT') {
          putCalls += 1;
          return { statusCode: 200, headers: {}, body: JSON.stringify({ ok: true }) };
        }
        const parsed = JSON.parse(biddingApiJson) as Record<string, unknown>;
        parsed.leader_id = leaderIdOverride;
        return { statusCode: 200, headers: {}, body: JSON.stringify(parsed) };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const nowMs = Date.parse('2026-11-29T14:00:00Z');
    const { service, auth } = await createService(requester, nowMs);

    // Unauthenticated rejected
    await expect(
      service.placeBid({ listingId: 'kart-graf-sapphire', maxPriceLimitPln: 20 })
    ).rejects.toThrow(LokalnieAuthError);

    await auth.completeLogin('_ui_key=SFMyNTY.valid.tok', 'allegrolokalnie.pl');

    // Layer 1: >2 decimals rejected
    await expect(
      service.placeBid({ listingId: 'kart-graf-sapphire', maxPriceLimitPln: 20.123 })
    ).rejects.toThrow(/decimal places/i);

    // Layer 4: skip_if_winning skips cleanly without PUT
    leaderIdOverride = '00000000-0000-0000-0000-000000000001'; // matches konto-obserwowane userId
    const skipped = await service.placeBid({
      listingId: 'kart-graf-sapphire',
      maxPriceLimitPln: 50,
    });
    expect(skipped.placed).toBe(false);
    expect(skipped.skippedReason).toBe('already_winning');
    expect(putCalls).toBe(0);

    // Outbid -> proceeds to ceiling / dry_run checks
    leaderIdOverride = 'other-leader';

    // Layer 5a: BID_EXCEEDS_LIMIT (min bid is 11 PLN, limit 10.50 PLN)
    await expect(
      service.placeBid({ listingId: 'kart-graf-sapphire', maxPriceLimitPln: 10.5 })
    ).rejects.toThrow(/max_price_limit_pln/i);

    // Layer 5b: LOKALNIE_MAX_BID_PLN server ceiling
    process.env.LOKALNIE_MAX_BID_PLN = '10';
    await expect(
      service.placeBid({ listingId: 'kart-graf-sapphire', maxPriceLimitPln: 50 })
    ).rejects.toThrow(/LOKALNIE_MAX_BID_PLN/i);
    process.env.LOKALNIE_MAX_BID_PLN = '100';

    // Layer 6a: dry_run=true default does NOT call PUT even when LOKALNIE_ALLOW_LIVE_BIDDING is unset
    const dryRes = await service.placeBid({
      listingId: 'kart-graf-sapphire',
      maxPriceLimitPln: 50,
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.placed).toBe(false);
    expect(dryRes.bidAmountCents).toBe(1100);
    expect(putCalls).toBe(0);

    // Layer 6b: dry_run=false blocked when LOKALNIE_ALLOW_LIVE_BIDDING !== 'true'
    await expect(
      service.placeBid({ listingId: 'kart-graf-sapphire', maxPriceLimitPln: 50, dryRun: false })
    ).rejects.toThrow(/LOKALNIE_ALLOW_LIVE_BIDDING/i);
    expect(putCalls).toBe(0);

    // Layer 6c: live PUT succeeds once and idempotency_key deduplicates repeats
    process.env.LOKALNIE_ALLOW_LIVE_BIDDING = 'true';
    const live1 = await service.placeBid({
      listingId: 'kart-graf-sapphire',
      maxPriceLimitPln: 50,
      dryRun: false,
      idempotencyKey: 'snipe-key-1',
    });
    expect(live1.placed).toBe(true);
    expect(putCalls).toBe(1);

    const live2 = await service.placeBid({
      listingId: 'kart-graf-sapphire',
      maxPriceLimitPln: 50,
      dryRun: false,
      idempotencyKey: 'snipe-key-1',
    });
    expect(live2.deduplicated).toBe(true);
    expect(putCalls).toBe(1);

    // WAF errors always propagate
    simulateWaf = true;
    await expect(service.getBiddingStatus('kart-graf-sapphire')).rejects.toThrow(LokalnieWafError);
  });

  it('lists active & won bids via konto fixtures and exposes 2 basic / 4 full auction tools', async () => {
    const licytujeHtml = await readFixture('konto-licytuje.html');
    const kupioneHtml = await readFixture('konto-kupione.html');
    const kontoObs = await readFixture('konto-obserwowane.html');

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 200, headers: {}, body: kontoObs };
      }
      if (url.includes('/konto/oferty/licytuje')) {
        return { statusCode: 200, headers: {}, body: licytujeHtml };
      }
      if (url.includes('/konto/oferty/kupione')) {
        return { statusCode: 200, headers: {}, body: kupioneHtml };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const { service, auth } = await createService(requester);
    await auth.completeLogin('_ui_key=SFMyNTY.valid.tok', 'allegrolokalnie.pl');

    const basicServer = new McpServer({ name: 'a-basic', version: '0.1.0' });
    registerAuctionTools(basicServer, service, { mode: 'basic' });
    const [bc, bs] = InMemoryTransport.createLinkedPair();
    const bClient = new Client({ name: 'bc', version: '0.1.0' });
    await Promise.all([basicServer.connect(bs), bClient.connect(bc)]);
    try {
      const bTools = await bClient.listTools();
      expect(bTools.tools.map((t) => t.name).sort()).toEqual([
        'discover_ending_auctions',
        'get_bidding_status',
      ]);
    } finally {
      await bClient.close().catch(() => undefined);
      await basicServer.close().catch(() => undefined);
    }

    const fullServer = new McpServer({ name: 'a-full', version: '0.1.0' });
    registerAuctionTools(fullServer, service, { mode: 'full', toolPrefix: 'al_' });
    const [fc, fsT] = InMemoryTransport.createLinkedPair();
    const fClient = new Client({ name: 'fc', version: '0.1.0' });
    await Promise.all([fullServer.connect(fsT), fClient.connect(fc)]);
    try {
      const fTools = await fClient.listTools();
      expect(fTools.tools.map((t) => t.name).sort()).toEqual([
        'al_discover_ending_auctions',
        'al_get_bidding_status',
        'al_list_my_bids',
        'al_place_bid',
      ]);

      const myBidsRes = await fClient.callTool({ name: 'al_list_my_bids', arguments: {} });
      const parsedBids = JSON.parse((myBidsRes.content as Array<{ text: string }>)[0]!.text) as {
        returnedCount: number;
        bids: Array<{ status: string }>;
      };
      expect(parsedBids.returnedCount).toBeGreaterThan(0);
      expect(parsedBids.bids[0]?.status).toBe('won');
    } finally {
      await fClient.close().catch(() => undefined);
      await fullServer.close().catch(() => undefined);
    }
  });

  it('hydrates cold-start LOKALNIE_SESSION_COOKIE in getBiddingStatus and parses active bids & 0-bid increments', async () => {
    const authedOffer = await readFixture('oferta-auction-authed.html');
    const zeroBidApi = await readFixture('api-bidding-zero-bids.json');
    const kontoObs = await readFixture('konto-obserwowane.html');

    process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=SFMyNTY.coldstart.tok';
    const seenAuthHeaders: string[] = [];
    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      const headers = opts.headers as Record<string, string> | undefined;
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 200, headers: {}, body: kontoObs };
      }
      if (url.includes('/oferta/')) {
        return { statusCode: 200, headers: {}, body: authedOffer };
      }
      if (url.includes('/api/offers/biddings/')) {
        seenAuthHeaders.push(headers?.Cookie ?? '');
        const zeroParsed = JSON.parse(zeroBidApi) as Record<string, unknown>;
        return { statusCode: 200, headers: {}, body: JSON.stringify(zeroParsed) };
      }
      if (url.includes('/konto/oferty/licytuje')) {
        return {
          statusCode: 200,
          headers: {},
          body: `
            <html data-config='{"current_user":{"id":"00000000-0000-0000-0000-000000000001"}}'>
              <body>
                <div data-testid="my-offers-list">
                  <article data-offer-id="offer-xyz">
                    <a href="/oferta/rtx-3060-test">RTX 3060 Test</a>
                    <span class="ml-offer-price">850 zł</span>
                    <span>Wygrywasz licytację</span>
                  </article>
                </div>
              </body>
            </html>
          `,
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const { service } = await createService(requester, Date.parse('2026-11-29T14:00:00Z'));
    const status = await service.getBiddingStatus('rtx-3060-test');
    expect(status.source).toBe('authenticated_api');
    expect(seenAuthHeaders[0]).toContain('coldstart.tok');
    // leader_id is null on known user -> explicitly false (not null)
    expect(status.isWinning).toBe(false);

    const activeBids = await service.listMyBids({ includeWon: false });
    expect(activeBids.bids).toHaveLength(1);
    expect(activeBids.bids[0]).toMatchObject({
      offerId: 'offer-xyz',
      status: 'winning',
      pricePln: 850,
    });
  });

  it('returns partial ending-auction results on mid-sweep WAF and rethrows when page 1 fails', async () => {
    const gpuHtml = await readFixture('oferty-gpus-auctions.html');
    const seenPages: number[] = [];

    const midSweepRequester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const sp = opts.searchParams as Record<string, unknown> | undefined;
      const page = Number(sp?.page ?? 1);
      seenPages.push(page);
      if (page === 1) {
        return { statusCode: 200, headers: {}, body: gpuHtml };
      }
      return { statusCode: 429, headers: {}, body: 'allegrocaptcha challenge' };
    });

    const nowMs = Date.parse('2026-11-29T20:00:00.000Z');
    const { service } = await createService(midSweepRequester, nowMs);

    const partialRes = await service.discoverEndingAuctions({
      category: 'gpus',
      maxMinutesLeft: 180,
      maxPages: 3,
      limit: 10,
    });

    expect(seenPages).toEqual([1, 2]);
    expect(partialRes.pagesSwept).toBe(1);
    expect(partialRes.totalScanned).toBe(60);
    expect(partialRes.listings.length).toBeGreaterThan(0);
    expect(partialRes.partial).toBe(true);
    expect(partialRes.wafError).toMatchObject({
      error: true,
      code: 'LOKALNIE_WAF_BLOCKED',
      statusCode: 429,
    });

    // Page 1 failure must rethrow LokalnieWafError (0 pages swept)
    const page1FailRequester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 429,
      headers: {},
      body: 'allegrocaptcha challenge',
    });
    const { service: failingService } = await createService(page1FailRequester, nowMs);
    await expect(
      failingService.discoverEndingAuctions({
        category: 'gpus',
        maxMinutesLeft: 180,
        maxPages: 3,
      })
    ).rejects.toThrow(LokalnieWafError);
  });

  it('treats 302 -> /logowanie on /api/offers/biddings/{id} as LokalnieAuthError without WAF trip and disables redirects on placeBid PUT', async () => {
    const authedOffer = await readFixture('oferta-auction-authed.html');
    const biddingApiJson = await readFixture('api-bidding-active.json');
    const kontoObs = await readFixture('konto-obserwowane.html');

    let return302OnBiddingGet = true;
    let return302OnPut = false;
    const requestedUrls: string[] = [];
    const seenPutConfigs: Array<Record<string, unknown>> = [];

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      requestedUrls.push(`${String(opts.method ?? 'GET')} ${url}`);
      if (url.includes('/logowanie')) {
        throw new Error('Must never follow 302 redirect to /logowanie');
      }
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 200, headers: {}, body: kontoObs };
      }
      if (url.includes('/oferta/')) {
        return { statusCode: 200, headers: {}, body: authedOffer };
      }
      if (url.includes('/api/offers/biddings/')) {
        if (opts.method === 'PUT') {
          seenPutConfigs.push(opts);
          if (return302OnPut) {
            return {
              statusCode: 302,
              headers: { location: 'https://allegrolokalnie.pl/logowanie' },
              body: '',
            };
          }
          return { statusCode: 200, headers: {}, body: JSON.stringify({ ok: true }) };
        }
        if (return302OnBiddingGet) {
          return {
            statusCode: 302,
            headers: { location: 'https://allegrolokalnie.pl/logowanie' },
            body: '',
          };
        }
        return { statusCode: 200, headers: {}, body: biddingApiJson };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const nowMs = Date.parse('2026-11-29T14:00:00Z');
    const { http, auth, service } = await createService(requester, nowMs);
    const requestJsonSpy = vi.spyOn(http, 'requestJson');

    await auth.completeLogin('_ui_key=SFMyNTY.valid.tok', 'allegrolokalnie.pl');

    // 1. Authenticated getBiddingStatus receiving 302 -> /logowanie recovers via anonymous SSR fallback without tripping WAF
    const fallbackStatus = await service.getBiddingStatus('acer-predator-gamingowy-od-1-zl');
    expect(fallbackStatus.source).toBe('anonymous_ssr');
    expect(http.getWafStatus('allegrolokalnie.pl').blocked).toBe(false);
    expect(requestedUrls.some((entry) => entry.includes('/logowanie'))).toBe(false);
    expect(requestJsonSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringContaining('/api/offers/biddings/'),
        followRedirect: false,
        manualRedirects: false,
      })
    );

    // 2. placeBid calls fetchBiddingStatusInternal(..., false) -> 302 throws LokalnieAuthError (and triggers withAuthRetry)
    await expect(
      service.placeBid({
        listingId: 'acer-predator-gamingowy-od-1-zl',
        maxPriceLimitPln: 50,
      })
    ).rejects.toThrow(LokalnieAuthError);
    expect(http.getWafStatus('allegrolokalnie.pl').blocked).toBe(false);

    // 3. When SessionRefreshProvider recovers the session on 302, getBiddingStatus upgrades to authenticated_api
    const refreshMock = vi.fn(async () => {
      return302OnBiddingGet = false;
      return '_ui_key=SFMyNTY.refreshed.tok';
    });
    http.setSessionRefreshProvider({ refreshSession: refreshMock });

    return302OnBiddingGet = true;
    const recoveredStatus = await service.getBiddingStatus('acer-predator-gamingowy-od-1-zl');
    expect(refreshMock).toHaveBeenCalledWith({
      domain: 'allegrolokalnie.pl',
      reason: 'revoked',
    });
    expect(recoveredStatus.source).toBe('authenticated_api');
    expect(http.getWafStatus('allegrolokalnie.pl').blocked).toBe(false);

    // 4. placeBid PUT passes followRedirect: false & manualRedirects: false and never follows 302
    process.env.LOKALNIE_ALLOW_LIVE_BIDDING = 'true';
    return302OnPut = true;
    requestJsonSpy.mockClear();

    await expect(
      service.placeBid({
        listingId: 'acer-predator-gamingowy-od-1-zl',
        maxPriceLimitPln: 50,
        dryRun: false,
      })
    ).rejects.toThrow(LokalnieApiError);

    expect(seenPutConfigs).toHaveLength(1);
    expect(seenPutConfigs[0]?.followRedirect).toBe(false);
    expect(requestedUrls.some((entry) => entry.includes('/logowanie'))).toBe(false);
    expect(requestJsonSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'PUT',
        followRedirect: false,
        manualRedirects: false,
      })
    );
    expect(http.getWafStatus('allegrolokalnie.pl').blocked).toBe(false);

    // 5. 307 and 308 redirects behave identically to 302 on getBiddingStatus & placeBid PUT
    for (const redirStatus of [307, 308] as const) {
      http.setSessionRefreshProvider(undefined);
      return302OnBiddingGet = false;
      return302OnPut = false;
      const statusOverrideRequester: HttpRequester = async (opts) => {
        const url = String(opts.url);
        if (url.includes('/logowanie')) {
          throw new Error(`Must never follow ${redirStatus} redirect`);
        }
        if (url.includes('/konto/oferty/obserwowane')) {
          return { statusCode: 200, headers: {}, body: kontoObs };
        }
        if (url.includes('/oferta/')) {
          return { statusCode: 200, headers: {}, body: authedOffer };
        }
        if (url.includes('/api/offers/biddings/')) {
          if (opts.method === 'PUT') {
            return {
              statusCode: redirStatus,
              headers: { location: 'https://allegrolokalnie.pl/logowanie' },
              body: '',
            };
          }
          if (return302OnBiddingGet) {
            return {
              statusCode: redirStatus,
              headers: { location: 'https://allegrolokalnie.pl/logowanie' },
              body: '',
            };
          }
          const parsed = JSON.parse(biddingApiJson) as Record<string, unknown>;
          parsed.leader_id = 'other-leader';
          return { statusCode: 200, headers: {}, body: JSON.stringify(parsed) };
        }
        throw new Error(`Unexpected URL ${url}`);
      };

      const {
        http: rHttp,
        auth: rAuth,
        service: rService,
      } = await createService(statusOverrideRequester, nowMs);
      await rAuth.completeLogin('_ui_key=SFMyNTY.valid.tok', 'allegrolokalnie.pl');

      return302OnBiddingGet = true;
      const ssr = await rService.getBiddingStatus('acer-predator-gamingowy-od-1-zl');
      expect(ssr.source).toBe('anonymous_ssr');
      await expect(
        rService.placeBid({ listingId: 'acer-predator-gamingowy-od-1-zl', maxPriceLimitPln: 50 })
      ).rejects.toThrow(LokalnieAuthError);

      return302OnBiddingGet = false;
      await expect(
        rService.placeBid({
          listingId: 'acer-predator-gamingowy-od-1-zl',
          maxPriceLimitPln: 50,
          dryRun: false,
        })
      ).rejects.toMatchObject({ statusCode: redirStatus });
      expect(rHttp.getWafStatus('allegrolokalnie.pl').blocked).toBe(false);
    }
  });

  it('hydrates cold-start stored session before /oferta/<slug> in getBiddingStatus, falls back cleanly on auth error without duplicate verify calls, and propagates WAF errors', async () => {
    const authedOffer = await readFixture('oferta-auction-authed.html');
    const anonOffer = await readFixture('oferta-auction-active.html');
    const biddingApiJson = await readFixture('api-bidding-active.json');
    const kontoObs = await readFixture('konto-obserwowane.html');

    // 1. Cold-start valid stored session hydrates CookieJar BEFORE /oferta/<slug>
    const storedDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-auctions-cold-'));
    try {
      const authPath = path.join(storedDir, 'auth.json');
      const seedStorage = new AuthStorage(authPath);
      await seedStorage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.stored-coldstart.tok', wdctx: 'wd-1' },
        csrfToken: 'stored-csrf-token',
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: Date.now() - 1_000,
        verifiedAt: Date.now() - 1_000,
        expiresAt: Date.now() + 600_000,
      });

      const requestLog: Array<{ url: string; cookie: string }> = [];
      const coldRequester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        const url = String(opts.url);
        const headers = opts.headers as Record<string, string> | undefined;
        requestLog.push({ url, cookie: headers?.Cookie ?? '' });
        if (url.includes('/oferta/')) {
          return { statusCode: 200, headers: {}, body: authedOffer };
        }
        if (url.includes('/api/offers/biddings/')) {
          return { statusCode: 200, headers: {}, body: biddingApiJson };
        }
        throw new Error(`Unexpected URL ${url}`);
      });

      const coldHttp = new LokalnieHttpClient({
        requester: coldRequester,
        baseRetryDelayMs: 0,
        minRequestIntervalMs: 0,
      });
      createdClients.push(coldHttp);
      const coldStorage = new AuthStorage(authPath);
      const coldAuth = new AuthManager(coldHttp, coldStorage);
      const coldAdapter = new LokalnieAdapter({ httpClient: coldHttp, authManager: coldAuth });
      const coldService = new AuctionsService({
        adapter: coldAdapter,
        httpClient: coldHttp,
        authManager: coldAuth,
        now: () => Date.parse('2026-11-29T14:00:00Z'),
      });

      expect(await coldAuth.isAuthenticatedHint('allegrolokalnie.pl')).toBe(true);
      expect(await coldHttp.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBeUndefined();

      const status = await coldService.getBiddingStatus('karta-graficzna-sapphire-hd-7850-1gb-j4i');
      expect(status.source).toBe('authenticated_api');
      expect(status.bidsCount).toBe(4);
      expect(status.biddersCount).toBe(3);
      expect(status.isAvailable).toBe(true);

      const offerReq = requestLog.find((entry) => entry.url.includes('/oferta/'));
      expect(offerReq).toBeDefined();
      expect(offerReq?.cookie).toContain('_ui_key=SFMyNTY.stored-coldstart.tok');
    } finally {
      await fs.rm(storedDir, { recursive: true, force: true }).catch(() => undefined);
    }

    // 2. Pre-hydration LokalnieAuthError falls back cleanly to anonymous SSR without calling verifySessionRemote twice
    process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=SFMyNTY.revoked-env.tok';
    let verifyCalls = 0;
    let biddingApiCalls = 0;
    const authFailRequester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        verifyCalls += 1;
        return {
          statusCode: 302,
          headers: { location: 'https://allegrolokalnie.pl/logowanie' },
          body: '',
        };
      }
      if (url.includes('/oferta/')) {
        return { statusCode: 200, headers: {}, body: anonOffer };
      }
      if (url.includes('/api/offers/biddings/')) {
        biddingApiCalls += 1;
        return { statusCode: 200, headers: {}, body: biddingApiJson };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const { service: fallbackService, auth: fallbackAuth } = await createService(
      authFailRequester,
      Date.parse('2026-11-29T14:00:00Z')
    );
    expect(await fallbackAuth.isAuthenticatedHint('allegrolokalnie.pl')).toBe(true);

    const ssrStatus = await fallbackService.getBiddingStatus('acer-predator-gamingowy-od-1-zl');
    expect(ssrStatus.source).toBe('anonymous_ssr');
    expect(verifyCalls).toBe(1);
    expect(biddingApiCalls).toBe(0);

    // 3. Pre-hydration LokalnieWafError propagates immediately before /oferta/<slug>
    let offerCallsOnWaf = 0;
    const wafRequester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 429, headers: {}, body: 'allegrocaptcha challenge' };
      }
      if (url.includes('/oferta/')) {
        offerCallsOnWaf += 1;
        return { statusCode: 200, headers: {}, body: kontoObs };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const { service: wafService } = await createService(
      wafRequester,
      Date.parse('2026-11-29T14:00:00Z')
    );
    await expect(
      wafService.getBiddingStatus('acer-predator-gamingowy-od-1-zl')
    ).rejects.toThrow(LokalnieWafError);
    expect(offerCallsOnWaf).toBe(0);
  });

  it('resolves hintDomain from URL vs bare UUID in cold-start getBiddingStatus and propagates transient 503 vs clean 401 SSR fallback', async () => {
    const authedOffer = await readFixture('oferta-auction-authed.html');
    const anonOffer = await readFixture('oferta-auction-active.html');
    const biddingApiJson = await readFixture('api-bidding-active.json');
    const offerUuid = '2e489c05-922d-4ebb-a0c8-6f6dcdf466d7';
    const offerSlug = 'karta-graficzna-sapphire-hd-7850-1gb-j4i';

    // 1. Cold-start URL vs bare UUID both hydrate stored session before /oferta/<slug>
    const storedDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-auctions-cold-url-uuid-'));
    try {
      const authPath = path.join(storedDir, 'auth.json');
      const seedStorage = new AuthStorage(authPath);
      await seedStorage.saveSession({
        domain: 'allegrolokalnie.pl',
        cookies: { _ui_key: 'SFMyNTY.cold-url-uuid.tok', wdctx: 'wd-cold' },
        csrfToken: 'cold-csrf',
        userId: '00000000-0000-0000-0000-000000000001',
        obtainedAt: Date.now() - 1_000,
        verifiedAt: Date.now() - 1_000,
        expiresAt: Date.now() + 600_000,
      });

      for (const identifier of [`https://allegrolokalnie.pl/oferta/${offerSlug}`, offerUuid]) {
        const requestLog: Array<{ url: string; cookie: string }> = [];
        const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
          const url = String(opts.url);
          const headers = opts.headers as Record<string, string> | undefined;
          requestLog.push({ url, cookie: headers?.Cookie ?? '' });
          if (url.includes('/api/additionaldata/offers')) {
            return {
              statusCode: 200,
              headers: {},
              body: JSON.stringify([{ offer_id: offerUuid, item_id: offerSlug }]),
            };
          }
          if (url.includes('/oferta/')) {
            return { statusCode: 200, headers: {}, body: authedOffer };
          }
          if (url.includes('/api/offers/biddings/')) {
            return { statusCode: 200, headers: {}, body: biddingApiJson };
          }
          throw new Error(`Unexpected URL ${url}`);
        });

        const http = new LokalnieHttpClient({
          requester: req,
          baseRetryDelayMs: 0,
          minRequestIntervalMs: 0,
        });
        createdClients.push(http);
        const auth = new AuthManager(http, new AuthStorage(authPath));
        const adapter = new LokalnieAdapter({ httpClient: http, authManager: auth });
        const svc = new AuctionsService({
          adapter,
          httpClient: http,
          authManager: auth,
          now: () => Date.parse('2026-11-29T14:00:00Z'),
        });

        const res = await svc.getBiddingStatus(identifier);
        expect(res.source).toBe('authenticated_api');
        const firstRequest = requestLog[0];
        expect(firstRequest?.cookie).toContain('_ui_key=SFMyNTY.cold-url-uuid.tok');
      }
    } finally {
      await fs.rm(storedDir, { recursive: true, force: true }).catch(() => undefined);
    }

    // 2. isAuthenticatedHint=true + pre-hydration 503 -> propagates LokalnieApiError (503) without /oferta/ call
    process.env.LOKALNIE_SESSION_COOKIE = '_ui_key=SFMyNTY.env-503-probe.tok';
    let offerCallsOn503 = 0;
    const req503 = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 503, headers: {}, body: 'Service Unavailable' };
      }
      if (url.includes('/oferta/')) {
        offerCallsOn503 += 1;
        return { statusCode: 200, headers: {}, body: anonOffer };
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    const { service: svc503 } = await createService(
      req503,
      Date.parse('2026-11-29T14:00:00Z')
    );
    await expect(svc503.getBiddingStatus(offerUuid)).rejects.toMatchObject({ statusCode: 503 });
    expect(offerCallsOn503).toBe(0);

    // 3. isAuthenticatedHint=true + pre-hydration 401 -> clean anonymous_ssr fallback without duplicate verify calls
    let verifyCalls401 = 0;
    let biddingApiCalls401 = 0;
    const req401 = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        verifyCalls401 += 1;
        return { statusCode: 401, headers: {}, body: 'Unauthorized' };
      }
      if (url.includes('/oferta/')) {
        return { statusCode: 200, headers: {}, body: anonOffer };
      }
      if (url.includes('/api/offers/biddings/')) {
        biddingApiCalls401 += 1;
        return { statusCode: 200, headers: {}, body: biddingApiJson };
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    const { service: svc401 } = await createService(
      req401,
      Date.parse('2026-11-29T14:00:00Z')
    );
    const ssrOn401 = await svc401.getBiddingStatus('acer-predator-gamingowy-od-1-zl');
    expect(ssrOn401.source).toBe('anonymous_ssr');
    expect(verifyCalls401).toBe(1);
    expect(biddingApiCalls401).toBe(0);
  });
});

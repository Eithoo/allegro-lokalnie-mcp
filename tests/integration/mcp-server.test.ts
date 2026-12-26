import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequester } from '../../src/http/client.js';
import { buildServerInstructions, createLokalnieMcpServer } from '../../src/server.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

async function readFixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES_DIR, name), 'utf-8');
}

describe('Integration — Full & Basic MCP Server Tool Surface over InMemoryTransport', () => {
  let tempDir: string;

  afterEach(async () => {
    delete process.env.LOKALNIE_SESSION_COOKIE;
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('executes all 4 basic-mode tools zero-auth with accurate annotations', async () => {
    const gpuHtml = await readFixture('oferty-gpus-auctions.html');
    const offerHtml = await readFixture('oferta-auction-active.html');
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-int-basic-'));

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/oferty')) {
        return { statusCode: 200, headers: {}, body: gpuHtml };
      }
      if (url.includes('/oferta/')) {
        return { statusCode: 200, headers: {}, body: offerHtml };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const ctx = createLokalnieMcpServer({
      toolMode: 'basic',
      authFilePath: path.join(tempDir, 'auth.json'),
      httpClientConfig: { requester, baseRetryDelayMs: 0, minRequestIntervalMs: 0 },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await ctx.server.connect(sT);
    const client = new Client({ name: 'int-basic', version: '1.0.0' });
    await client.connect(cT);

    try {
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toMatch(/no login required/i);
      expect(instructions).toMatch(/queries\[\]/i);
      expect(instructions).toMatch(/parallel/i);
      expect(instructions).not.toMatch(/login_start|login_complete/i);

      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(4);
      for (const tool of listed.tools) {
        expect(tool.description ?? '').toMatch(/^\[No login required/);
        expect(tool.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        });
      }
      const basicSearchTool = listed.tools.find((t) => t.name === 'search_listings_basic');
      expect(basicSearchTool?.description).toMatch(/per_query_limit/);
      expect(
        (basicSearchTool?.inputSchema as { properties?: Record<string, unknown> })?.properties
      ).toHaveProperty('per_query_limit');

      const r1 = await client.callTool({
        name: 'search_listings_basic',
        arguments: { category: 'gpus', limit: 3 },
      });
      expect(r1.isError).toBeFalsy();

      const r2 = await client.callTool({
        name: 'get_listing_details',
        arguments: { listing_id: 'acer-predator-gamingowy-od-1-zl' },
      });
      expect(r2.isError).toBeFalsy();

      const r3 = await client.callTool({
        name: 'discover_ending_auctions',
        arguments: { category: 'gpus', max_minutes_left: 10000, max_pages: 1 },
      });
      expect(r3.isError).toBeFalsy();

      const r4 = await client.callTool({
        name: 'get_bidding_status',
        arguments: { listing_id: 'acer-predator-gamingowy-od-1-zl' },
      });
      expect(r4.isError).toBeFalsy();
      expect(JSON.parse((r4.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        source: 'anonymous_ssr',
      });
    } finally {
      await client.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
      ctx.destroy();
    }
  });

  it('validates all 20 full-mode tool annotations and cleanly gates unauthenticated private calls', async () => {
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-int-full-'));
    const requester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: '<html></html>',
    });

    const ctx = createLokalnieMcpServer({
      toolMode: 'full',
      authFilePath: path.join(tempDir, 'auth.json'),
      httpClientConfig: { requester, baseRetryDelayMs: 0, minRequestIntervalMs: 0 },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await ctx.server.connect(sT);
    const client = new Client({ name: 'int-full', version: '1.0.0' });
    await client.connect(cT);

    try {
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain('Public / No login required');
      expect(instructions).toContain('Requires login');
      expect(instructions).toContain('Session setup');
      expect(instructions).toMatch(/queries\[\]/i);
      expect(instructions).toMatch(/parallel/i);

      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(20);
      const advancedSearchTool = listed.tools.find((t) => t.name === 'search_listings');
      expect(advancedSearchTool?.description).toMatch(/per_query_limit/);
      expect(advancedSearchTool?.description).toMatch(/parallel/i);
      expect(
        (advancedSearchTool?.inputSchema as { properties?: Record<string, unknown> })?.properties
      ).toHaveProperty('per_query_limit');

      const descriptionsByName = new Map(listed.tools.map((t) => [t.name, t.description ?? '']));
      const expectedPrefixes: Record<string, string> = {
        search_listings_basic: '[No login required]',
        search_listings: '[No login required]',
        get_listing_details: '[No login required]',
        get_seller_listings: '[No login required]',
        get_similar_listings: '[No login required]',
        suggest_locations_and_categories: '[No login required]',
        discover_ending_auctions: '[No login required]',
        check_health: '[No login required]',
        get_auth_status: '[No login required]',
        get_bidding_status: '[No login required; auto-enriches if logged in]',
        list_favorites: '[Requires login]',
        add_favorite: '[Requires login]',
        remove_favorite: '[Requires login]',
        list_saved_searches: '[Requires login]',
        remove_saved_search: '[Requires login]',
        place_bid: '[Requires login]',
        list_my_bids: '[Requires login]',
        login_start: '[Auth setup',
        login_complete: '[Auth setup',
        logout: '[Auth setup',
      };
      expect([...descriptionsByName.keys()].sort()).toEqual(Object.keys(expectedPrefixes).sort());
      for (const [name, prefix] of Object.entries(expectedPrefixes)) {
        expect(descriptionsByName.get(name)?.startsWith(prefix)).toBe(true);
      }

      const byName = new Map(listed.tools.map((t) => [t.name, t.annotations]));
      expect(byName.get('place_bid')).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      });
      expect(byName.get('remove_favorite')).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      });
      expect(byName.get('remove_saved_search')).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      });
      expect(byName.get('add_favorite')).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });

      const unauthFav = await client.callTool({ name: 'list_favorites', arguments: {} });
      expect(unauthFav.isError).toBe(true);
      expect((unauthFav.content as Array<{ text: string }>)[0]!.text).toContain(
        'LOKALNIE_AUTH_ERROR'
      );

      const prefixedBasic = buildServerInstructions('basic', 'al_');
      expect(prefixedBasic).toContain('al_search_listings_basic');
      expect(prefixedBasic).toContain('al_get_bidding_status');
      const prefixedNoUnderscore = buildServerInstructions('basic', 'al');
      expect(prefixedNoUnderscore).toContain('alsearch_listings_basic');
      const prefixedFull = buildServerInstructions('full', 'al_');
      expect(prefixedFull).toContain('al_login_complete');
      expect(prefixedFull).toContain('al_place_bid');
    } finally {
      await client.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
      ctx.destroy();
    }
  });

  it('replays concurrent batched search_listings WAF incident with partial preservation and inside-queue circuit-breaker fast-fail', async () => {
    const thinkpadHtml = await readFixture('oferty-search-thinkpad.html');
    const gpuHtml = await readFixture('oferty-gpus-auctions.html');
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-int-waf-batch-'));

    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    const requestedUrls: string[] = [];

    let markGammaEntered!: () => void;
    const gammaEntered = new Promise<void>((resolve) => {
      markGammaEntered = resolve;
    });
    let releaseGamma!: () => void;
    const gammaGate = new Promise<void>((resolve) => {
      releaseGamma = resolve;
    });

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      requestedUrls.push(url);

      if (url.endsWith('/oferty/q/thinkpad')) {
        return { statusCode: 200, headers: {}, body: thinkpadHtml };
      }
      if (url.endsWith('/oferty/q/gpu')) {
        return { statusCode: 200, headers: {}, body: gpuHtml };
      }
      if (url.endsWith('/oferty/q/iphone')) {
        markGammaEntered();
        await gammaGate;
        return {
          statusCode: 429,
          headers: { 'retry-after': '45' },
          body: '<html><head><title>allegrocaptcha</title></head><body><script src="https://geo.captcha-delivery.com/allegrocaptcha.js"></script></body></html>',
        };
      }
      throw new Error(`Unexpected upstream URL hit: ${url}`);
    });

    const ctx = createLokalnieMcpServer({
      toolMode: 'full',
      authFilePath: path.join(tempDir, 'auth.json'),
      httpClientConfig: {
        requester,
        baseRetryDelayMs: 0,
        minRequestIntervalMs: 10,
        maxRequestsPerMinute: 20,
      },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await ctx.server.connect(sT);
    const client = new Client({ name: 'int-waf-batch', version: '1.0.0' });
    await client.connect(cT);

    try {
      const batchAPromise = client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['thinkpad', 'gpu', 'iphone', 'macbook'],
          per_query_limit: 2,
          limit: 6,
          sort_by: 'relevance',
        },
      });

      await gammaEntered;

      const batchBPromise = client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['rtx 4090', 'ps5'],
          limit: 4,
        },
      });

      const queueDeadline = Date.now() + 3_000;
      while (ctx.httpClient.getRateLimitStatus('allegrolokalnie.pl').queuedRequests < 2) {
        if (Date.now() > queueDeadline) {
          throw new Error('Timed out waiting for Batch B to enter the per-host pacing queue');
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      releaseGamma();

      const [batchAResult, batchBResult] = await Promise.all([batchAPromise, batchBPromise]);

      expect(batchAResult.isError).toBeFalsy();
      const batchAPayload = JSON.parse(
        (batchAResult.content as Array<{ text: string }>)[0]!.text
      ) as {
        partial?: boolean;
        completedQueries?: string[];
        failedQuery?: string;
        skippedQueries?: string[];
        listings: Array<{ id: string }>;
        queryBreakdown?: Array<{
          query: string;
          status: string;
          matchedCount: number;
          returnedCount: number;
        }>;
        wafError?: Record<string, unknown>;
      };

      expect(batchAPayload.partial).toBe(true);
      expect(batchAPayload.completedQueries).toEqual(['thinkpad', 'gpu']);
      expect(batchAPayload.failedQuery).toBe('iphone');
      expect(batchAPayload.skippedQueries).toEqual(['macbook']);
      expect(batchAPayload.listings.length).toBeGreaterThan(0);
      expect(batchAPayload.queryBreakdown).toHaveLength(4);
      expect(batchAPayload.queryBreakdown?.[0]).toMatchObject({
        query: 'thinkpad',
        status: 'ok',
      });
      expect(batchAPayload.queryBreakdown?.[0]?.returnedCount).toBeGreaterThan(0);
      expect(batchAPayload.queryBreakdown?.[1]).toMatchObject({
        query: 'gpu',
        status: 'ok',
      });
      expect(batchAPayload.queryBreakdown?.[1]?.returnedCount).toBeGreaterThan(0);
      expect(batchAPayload.queryBreakdown?.[2]).toMatchObject({
        query: 'iphone',
        status: 'waf_blocked',
        matchedCount: 0,
        returnedCount: 0,
      });
      expect(batchAPayload.queryBreakdown?.[3]).toMatchObject({
        query: 'macbook',
        status: 'skipped',
        matchedCount: 0,
        returnedCount: 0,
      });
      expect(batchAPayload.wafError).toMatchObject({
        code: 'LOKALNIE_WAF_BLOCKED',
        statusCode: 429,
        source: 'upstream',
        marker: 'allegrocaptcha',
        retryAfterSource: 'header',
        retryAfterMs: 45_000,
        upstreamRetryAfter: '45',
        strikeCount: 1,
        usedSessionCookies: false,
      });

      expect(batchBResult.isError).toBe(true);
      const batchBPayload = JSON.parse(
        (batchBResult.content as Array<{ text: string }>)[0]!.text
      ) as Record<string, unknown>;
      expect(batchBPayload).toMatchObject({
        error: true,
        code: 'LOKALNIE_WAF_BLOCKED',
        statusCode: 429,
        source: 'circuit_breaker',
        marker: 'allegrocaptcha',
        retryAfterSource: 'header',
        upstreamRetryAfter: '45',
        strikeCount: 1,
      });
      expect(typeof batchBPayload.retryAfterMs).toBe('number');
      expect(batchBPayload.retryAfterMs as number).toBeGreaterThan(0);
      expect(batchBPayload.retryAfterMs as number).toBeLessThanOrEqual(45_000);

      expect(requestedUrls).toEqual([
        'https://allegrolokalnie.pl/oferty/q/thinkpad',
        'https://allegrolokalnie.pl/oferty/q/gpu',
        'https://allegrolokalnie.pl/oferty/q/iphone',
      ]);
      expect(requester).toHaveBeenCalledTimes(3);
      expect(ctx.httpClient.getRateLimitStatus('allegrolokalnie.pl')).toEqual({
        domain: 'allegrolokalnie.pl',
        minRequestIntervalMs: 10,
        maxRequestsPerMinute: 20,
        recentRequestsInWindow: 3,
        queuedRequests: 0,
      });
    } finally {
      releaseGamma();
      randomSpy.mockRestore();
      await client.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
      ctx.destroy();
    }
  });

  it('reports check_health WAF degradation and clears cooldown on clean probe_network recovery', async () => {
    const thinkpadHtml = await readFixture('oferty-search-thinkpad.html');
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-int-health-waf-'));

    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.endsWith('/oferty/q/thinkpad')) {
        return { statusCode: 200, headers: {}, body: thinkpadHtml };
      }
      if (url.endsWith('/oferty/q/iphone')) {
        return {
          statusCode: 429,
          headers: { 'retry-after': '45' },
          body: '<html><script src="https://geo.captcha-delivery.com/allegrocaptcha.js"></script></html>',
        };
      }
      if (url === 'https://allegrolokalnie.pl/oferty') {
        return { statusCode: 200, headers: {}, body: thinkpadHtml };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const ctx = createLokalnieMcpServer({
      toolMode: 'full',
      authFilePath: path.join(tempDir, 'auth.json'),
      httpClientConfig: {
        requester,
        baseRetryDelayMs: 0,
        minRequestIntervalMs: 10,
        maxRequestsPerMinute: 20,
      },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await ctx.server.connect(sT);
    const client = new Client({ name: 'int-health-waf', version: '1.0.0' });
    await client.connect(cT);

    try {
      const searchResult = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['thinkpad', 'iphone'],
          limit: 5,
        },
      });
      expect(searchResult.isError).toBeFalsy();
      expect(JSON.parse((searchResult.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        partial: true,
        completedQueries: ['thinkpad'],
        failedQuery: 'iphone',
      });

      const degradedResult = await client.callTool({
        name: 'check_health',
        arguments: {},
      });
      expect(degradedResult.isError).toBeFalsy();
      const degradedReport = JSON.parse(
        (degradedResult.content as Array<{ text: string }>)[0]!.text
      ) as {
        status: string;
        wafStatus: Record<string, Record<string, unknown>>;
        rateLimit: Record<string, Record<string, unknown>>;
      };

      expect(degradedReport.status).toBe('degraded');
      expect(degradedReport.wafStatus['allegrolokalnie.pl']).toMatchObject({
        domain: 'allegrolokalnie.pl',
        blocked: true,
        strikeCount: 1,
        lastStatusCode: 429,
        lastMarker: 'allegrocaptcha',
        lastRetryAfterSource: 'header',
        lastUpstreamRetryAfter: '45',
      });
      expect(typeof degradedReport.wafStatus['allegrolokalnie.pl']?.blockedUntil).toBe('string');
      expect(degradedReport.wafStatus['allegrolokalnie.pl']?.retryAfterMs as number).toBeGreaterThan(
        0
      );
      expect(degradedReport.rateLimit['allegrolokalnie.pl']).toEqual({
        domain: 'allegrolokalnie.pl',
        minRequestIntervalMs: 10,
        maxRequestsPerMinute: 20,
        recentRequestsInWindow: 2,
        queuedRequests: 0,
      });

      const recoveredResult = await client.callTool({
        name: 'check_health',
        arguments: { probe_network: true },
      });
      expect(recoveredResult.isError).toBeFalsy();
      const recoveredReport = JSON.parse(
        (recoveredResult.content as Array<{ text: string }>)[0]!.text
      ) as {
        status: string;
        probeResult?: Record<string, unknown>;
        wafStatus: Record<string, Record<string, unknown>>;
        rateLimit: Record<string, Record<string, unknown>>;
      };

      expect(recoveredReport.status).toBe('ok');
      expect(recoveredReport.probeResult).toMatchObject({
        success: true,
        statusCode: 200,
        domain: 'allegrolokalnie.pl',
      });
      expect(recoveredReport.wafStatus['allegrolokalnie.pl']).toEqual({
        domain: 'allegrolokalnie.pl',
        blocked: false,
      });
      expect(recoveredReport.rateLimit['allegrolokalnie.pl']).toEqual({
        domain: 'allegrolokalnie.pl',
        minRequestIntervalMs: 10,
        maxRequestsPerMinute: 20,
        recentRequestsInWindow: 3,
        queuedRequests: 0,
      });

      const followUp = await client.callTool({
        name: 'search_listings',
        arguments: { query: 'thinkpad', limit: 2 },
      });
      expect(followUp.isError).toBeFalsy();
      const followUpPayload = JSON.parse(
        (followUp.content as Array<{ text: string }>)[0]!.text
      ) as { listings: unknown[] };
      expect(followUpPayload.listings.length).toBeGreaterThan(0);
    } finally {
      randomSpy.mockRestore();
      await client.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
      ctx.destroy();
    }
  });
});

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LokalnieAdapter } from '../../src/adapters/lokalnie.js';
import { LokalnieHttpClient, type HttpRequester } from '../../src/http/client.js';
import { registerSearchTools } from '../../src/tools/search.tools.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

async function readFixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES_DIR, name), 'utf-8');
}

describe('Milestone 3 — LokalnieAdapter & 6 Zero-Auth Search Tools', () => {
  const createdClients: LokalnieHttpClient[] = [];

  const createClient = (requester: HttpRequester) => {
    const c = new LokalnieHttpClient({
      requester,
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
    });
    createdClients.push(c);
    return c;
  };

  afterEach(() => {
    while (createdClients.length > 0) {
      createdClients.pop()?.destroy();
    }
  });

  it('builds canonical 2-segment category + query URLs, applies source="lokalnie", and slices 60-card pages', async () => {
    const gpuHtml = await readFixture('oferty-gpus-auctions.html');
    const capturedUrls: Array<{
      url: string;
      params?: Record<string, string | number | boolean | undefined>;
    }> = [];

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      capturedUrls.push({
        url: String(opts.url),
        params: opts.searchParams as Record<string, string | number | boolean | undefined> | undefined,
      });
      return { statusCode: 200, headers: {}, body: gpuHtml };
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const res = await adapter.searchListings({
      categoryId: 'gpus',
      query: 'rtx',
      offerType: 'bidding',
      excludePromoted: true,
      sortBy: 'ending_soon',
      offset: 60,
      limit: 5,
    });

    // offset 60 -> page 2 (because Allegro Lokalnie uses 60 cards/page)
    expect(capturedUrls[0]?.url).toBe(
      'https://allegrolokalnie.pl/oferty/podzespoly-komputerowe/karty-graficzne-260019'
    );
    expect(capturedUrls[0]?.params).toMatchObject({
      string: 'rtx',
      zrodlo: 'lokalnie',
      typ: 'licytacja',
      page: 2,
    });
    expect(res.listings.length).toBeLessThanOrEqual(5);
    expect(res.listings.every((item) => !item.isPromoted)).toBe(true);
    // ending_soon sorted ascending
    const times = res.listings.map((l) => Date.parse(l.endingAt ?? '2099-01-01'));
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('drops currency-converted overshoot items exceeding maxPrice after EUR->PLN conversion', async () => {
    const html = await readFixture('oferty-search-thinkpad.html');
    const requester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: html,
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const res = await adapter.searchListings({
      query: 'thinkpad',
      maxPrice: 100,
      currency: 'EUR',
      limit: 20,
    });

    // All returned listings must satisfy exact PLN->EUR <= 100 EUR
    expect(res.priceFilter?.isConverted).toBe(true);
    for (const item of res.listings) {
      expect(item.price.convertedAmount).toBeDefined();
      expect(item.price.convertedAmount!).toBeLessThanOrEqual(100);
    }
  });

  it('resolves offer UUID via POST /api/additionaldata/offers and returns full Offer details', async () => {
    const additionalJson = await readFixture('api-additionaldata-offers.json');
    const offerHtml = await readFixture('oferta-auction-zero-bids.html');
    const listingHtml = await readFixture('oferty-gpus-auctions.html');

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.endsWith('/oferty')) {
        return { statusCode: 200, headers: {}, body: listingHtml };
      }
      if (url.endsWith('/api/additionaldata/offers')) {
        return { statusCode: 200, headers: {}, body: additionalJson };
      }
      if (url.includes('/oferta/playstation-2-ps2-karta-pamieci-orginalne-dwie-sztuki')) {
        return { statusCode: 200, headers: {}, body: offerHtml };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const details = await adapter.getListingDetails('4462c115-0861-4d38-b0fc-8162cb56c5ee');

    expect(details.slug).toBe('playstation-2-ps2-karta-pamieci-orginalne-dwie-sztuki');
    expect(details.offerType).toBe('bidding');
  });

  it('avoids double-encoding Client%3A119157391 handles in getSellerListings and fetches similar/suggestions', async () => {
    const sellerHtml = await readFixture('uzytkownik-listings.html');
    const offerHtml = await readFixture('oferta-buy-now.html');
    const similarJson = await readFixture('api-similar-offers.json');
    const citiesJson = await readFixture('graphql-cities-suggestions.json');
    const searchJson = await readFixture('graphql-search-suggestions.json');

    const seenUrls: string[] = [];
    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      seenUrls.push(url);
      if (url.includes('/uzytkownik/Client%3A119157391')) {
        return { statusCode: 200, headers: {}, body: sellerHtml };
      }
      if (url.includes('/oferta/lenovo-thinkpad-t450s-14-hd-i55200u-12gb-ram-sd-256gb')) {
        return { statusCode: 200, headers: {}, body: offerHtml };
      }
      if (url.includes('/api/similar_offers')) {
        return { statusCode: 200, headers: {}, body: similarJson };
      }
      if (url.endsWith('/mobile_api')) {
        const body = JSON.parse(String(opts.body ?? '{}')) as { operationName?: string };
        if (body.operationName === 'citiesSuggestions') {
          return { statusCode: 200, headers: {}, body: citiesJson };
        }
        if (body.operationName === 'searchSuggestions') {
          return { statusCode: 200, headers: {}, body: searchJson };
        }
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const sellerRes = await adapter.getSellerListings({ userId: 'Client%3A119157391' });
    expect(sellerRes.listings).toHaveLength(4);
    expect(seenUrls.some((u) => u.includes('%253A'))).toBe(false);

    const similar = await adapter.getSimilarListings({
      listingId: 'lenovo-thinkpad-t450s-14-hd-i55200u-12gb-ram-sd-256gb',
      limit: 5,
    });
    expect(similar).toHaveLength(5);
    expect(similar[0]?.id).toBe('d7a4e2fb-abf2-4486-9d9e-27017e33e11b');

    const suggestions = await adapter.suggestLocationsAndCategories('Warsz');
    expect(suggestions.locations.length).toBeGreaterThan(5);
    expect(suggestions.categories.length).toBeGreaterThan(0);
  });

  it('caps fetchListingImageBlocks at <= 5 MiB total decoded bytes and <= 20 images', async () => {
    // 2 MiB raw buffer -> 3rd image pushes total to 6 MiB and must stop cleanly
    const twoMbBuf = Buffer.alloc(2 * 1024 * 1024, 0xab);
    const requester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: { 'content-type': 'image/jpeg' },
      body: '',
      rawBody: twoMbBuf,
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const blocks = await adapter.fetchListingImageBlocks(
      [
        {
          id: 'offer-1',
          photos: [
            'https://a.allegroimg.com/original/1.jpg',
            'https://a.allegroimg.com/original/2.jpg',
            'https://a.allegroimg.com/original/3.jpg',
          ],
        },
      ],
      { maxImagesPerListing: 5, maxTotalImages: 20 }
    );

    expect(blocks).toHaveLength(2);
  });

  it('registers 2 search tools in basic mode and 6 in full mode via InMemoryTransport with keyword filtering', async () => {
    const thinkpadHtml = await readFixture('oferty-search-thinkpad.html');
    const gpuHtml = await readFixture('oferty-gpus-auctions.html');

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      if (String(opts.url).includes('/oferty/q/thinkpad')) {
        return { statusCode: 200, headers: {}, body: thinkpadHtml };
      }
      return { statusCode: 200, headers: {}, body: gpuHtml };
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });

    // Basic mode check
    const basicServer = new McpServer({ name: 'basic-test', version: '0.1.0' });
    registerSearchTools(basicServer, adapter, { mode: 'basic' });
    const [bClientT, bServerT] = InMemoryTransport.createLinkedPair();
    const basicClient = new Client({ name: 'c1', version: '0.1.0' });
    await Promise.all([basicServer.connect(bServerT), basicClient.connect(bClientT)]);
    try {
      const tools = await basicClient.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([
        'get_listing_details',
        'search_listings_basic',
      ]);
    } finally {
      await basicClient.close().catch(() => undefined);
      await basicServer.close().catch(() => undefined);
    }

    // Full mode check with prefix + batch queries + exclude_terms
    const fullServer = new McpServer({ name: 'full-test', version: '0.1.0' });
    registerSearchTools(fullServer, adapter, { mode: 'full', toolPrefix: 'al_' });
    const [fClientT, fServerT] = InMemoryTransport.createLinkedPair();
    const fullClient = new Client({ name: 'c2', version: '0.1.0' });
    await Promise.all([fullServer.connect(fServerT), fullClient.connect(fClientT)]);
    try {
      const tools = await fullClient.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([
        'al_get_listing_details',
        'al_get_seller_listings',
        'al_get_similar_listings',
        'al_search_listings',
        'al_search_listings_basic',
        'al_suggest_locations_and_categories',
      ]);
      for (const tool of tools.tools) {
        expect(tool.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        });
      }

      const searchRes = await fullClient.callTool({
        name: 'al_search_listings_basic',
        arguments: {
          queries: ['thinkpad', 'rtx'],
          exclude_terms: ['uszkodzony'],
          limit: 10,
        },
      });
      expect(searchRes.isError).toBeFalsy();
      const body = JSON.parse((searchRes.content as Array<{ text: string }>)[0]!.text) as {
        platform: string;
        returnedCount: number;
      };
      expect(body.platform).toBe('allegro_lokalnie');
      expect(body.returnedCount).toBe(10);
    } finally {
      await fullClient.close().catch(() => undefined);
      await fullServer.close().catch(() => undefined);
    }
  });

  it('spans multiple 60-item SSR pages for offset=55 limit=10 and enforces 20-image hard cap', async () => {
    const gpuHtml = await readFixture('oferty-gpus-auctions.html');
    const seenPages: number[] = [];
    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const sp = opts.searchParams as Record<string, unknown> | undefined;
      seenPages.push(Number(sp?.page ?? 1));
      return { statusCode: 200, headers: {}, body: gpuHtml };
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const cross = await adapter.searchListings({ categoryId: 'gpus', offset: 55, limit: 10 });
    expect(seenPages).toEqual([1, 2]);
    expect(cross.listings).toHaveLength(10);

    const tinyImg = Buffer.alloc(1024, 0xaa);
    const imgRequester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: { 'content-type': 'image/jpeg' },
      body: '',
      rawBody: tinyImg,
    });
    const imgAdapter = new LokalnieAdapter({ httpClient: createClient(imgRequester) });
    const manyUrls = Array.from({ length: 25 }, (_, i) => `https://a.allegroimg.com/original/${i}.jpg`);
    const blocks = await imgAdapter.fetchListingImageBlocks([{ id: '1', photos: manyUrls }], {
      maxImagesPerListing: 25,
      maxTotalImages: 25,
    });
    expect(blocks).toHaveLength(20);
  });
});

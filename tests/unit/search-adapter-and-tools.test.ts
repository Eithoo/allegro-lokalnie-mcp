import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getHasMoreUpstream,
  LokalnieAdapter,
  MAX_MULTI_QUERY_SUB_FETCH,
} from '../../src/adapters/lokalnie.js';
import { LokalnieHttpClient, type HttpRequester } from '../../src/http/client.js';
import {
  LokalnieApiError,
  LokalnieAuthError,
  LokalnieError,
  LokalnieWafError,
} from '../../src/http/errors.js';
import { registerSearchTools } from '../../src/tools/search.tools.js';
import type { BasicSearchResult, NormalizedSearchResult } from '../../src/types/domain.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

async function readFixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES_DIR, name), 'utf-8');
}

function buildSyntheticSearchHtml(options: {
  totalCount: number;
  hasNextPage?: boolean;
  page?: number;
  items: Array<{
    id: string;
    slug?: string;
    title: string;
    pricePln: number | null;
    promoted?: boolean;
    business?: boolean;
    delivery?: boolean;
  }>;
}): string {
  const page = options.page ?? 1;
  const hasNext = Boolean(options.hasNextPage);
  const navJson = JSON.stringify({
    page,
    pages_count: hasNext ? page + 1 : page,
    has_next_page: hasNext,
    has_previous_page: page > 1,
  });
  const cards = options.items
    .map((item) => {
      const slug = item.slug ?? item.id;
      const offerTypeClass =
        item.delivery === false
          ? 'mlc-itembox__offer-type--classified'
          : 'mlc-itembox__offer-type--buy_now';
      const offerTypeLabel = item.delivery === false ? 'Ogłoszenie' : 'Kup teraz';
      const priceText = item.pricePln === null ? 'Zamiana' : `${item.pricePln} zł`;
      return `
        <article class="mlc-itembox__container">
          <a class="mlc-card" href="https://allegrolokalnie.pl/oferta/${slug}" data-card-analytics-click="${item.id}">
            <h3 class="mlc-itembox__title${item.promoted ? ' mlc-itembox__title--promoting' : ''}">${item.title}</h3>
            <span class="mlc-itembox__offer-type ${offerTypeClass}">${offerTypeLabel}</span>
            <div class="mlc-itembox__price"><span class="ml-offer-price">${priceText}</span></div>
            <div class="mlc-itembox__location">Warszawa</div>
            ${item.business ? '<span class="ml-badges__badge">Firma</span>' : ''}
            ${item.promoted ? '<button class="mlc-itembox__promoted-button">Promowane</button>' : ''}
          </a>
        </article>
      `;
    })
    .join('\n');

  return `
    <html>
      <body>
        <h1>Wyniki wyszukiwania</h1>
        <div class="mlc-listing__offer-count">
          <span class="mlc-listing__offer-count__number">${options.totalCount}</span> ogłoszeń
        </div>
        <div data-mlc-listing-navigation='${navJson}'></div>
        ${cards}
      </body>
    </html>
  `;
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

  it('tracks accurate filtered totalCount, upstreamTotalCount, and totalCountScope while keeping unfiltered output unchanged', async () => {
    const singlePageHtml = buildSyntheticSearchHtml({
      totalCount: 5,
      hasNextPage: false,
      items: [
        { id: 'id-1', title: 'Anker Thunderbolt 4 Dock', pricePln: 600 },
        { id: 'id-2', title: 'Anker Thunderbolt 3 Mini', pricePln: 450, promoted: true },
        { id: 'id-3', title: 'Kabel USB-C bez nazwy', pricePln: 50 },
        { id: 'id-4', title: 'Anker ładowarka 65W', pricePln: 120 },
        { id: 'id-5', title: 'Stacja dokująca Dell', pricePln: 900, promoted: true },
      ],
    });
    const multiPageHtml = buildSyntheticSearchHtml({
      totalCount: 120,
      hasNextPage: true,
      items: [
        { id: 'm-1', title: 'Anker Thunderbolt 4 Pro', pricePln: 700 },
        { id: 'm-2', title: 'Inny produkt bez tokena', pricePln: 300 },
      ],
    });

    let serveMultiPage = false;
    const requester = vi.fn<HttpRequester>().mockImplementation(async () => ({
      statusCode: 200,
      headers: {},
      body: serveMultiPage ? multiPageHtml : singlePageHtml,
    }));

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });

    // 1. Unfiltered search omits upstreamTotalCount and totalCountScope (zero extra tokens)
    const unfiltered = await adapter.searchListings({ query: 'anker thunderbolt', limit: 3 });
    expect(unfiltered.totalCount).toBe(5);
    expect(unfiltered.upstreamTotalCount).toBeUndefined();
    expect(unfiltered.totalCountScope).toBeUndefined();
    expect(unfiltered.returnedCount).toBe(3);

    // 2. Single-page titleOnly filter -> exact filtered totalCount (before limit slicing)
    const exactFiltered = await adapter.searchListings({
      query: 'anker thunderbolt',
      titleOnly: true,
      limit: 1,
    });
    expect(exactFiltered.totalCount).toBe(2);
    expect(exactFiltered.upstreamTotalCount).toBe(5);
    expect(exactFiltered.totalCountScope).toBe('filtered_exact');
    expect(exactFiltered.returnedCount).toBe(1);

    // 3. Local PLN maxPrice: when no item is dropped, remains unfiltered; when promoted item exceeds cap, marks filtered_exact
    const noDropPrice = await adapter.searchListings({
      query: 'anker',
      maxPrice: 1000,
      limit: 10,
    });
    expect(noDropPrice.upstreamTotalCount).toBeUndefined();
    expect(noDropPrice.totalCountScope).toBeUndefined();

    const droppedByLocalPln = await adapter.searchListings({
      query: 'anker',
      maxPrice: 500,
      limit: 10,
    });
    expect(droppedByLocalPln.totalCount).toBe(3);
    expect(droppedByLocalPln.upstreamTotalCount).toBe(5);
    expect(droppedByLocalPln.totalCountScope).toBe('filtered_exact');

    // 4. Multi-page (has_next_page: true) with titleOnly -> filtered_window
    serveMultiPage = true;
    const windowFiltered = await adapter.searchListings({
      query: 'anker thunderbolt',
      titleOnly: true,
      limit: 10,
    });
    expect(windowFiltered.totalCount).toBe(1);
    expect(windowFiltered.upstreamTotalCount).toBe(120);
    expect(windowFiltered.totalCountScope).toBe('filtered_window');
  });

  it('preserves enriched items and remaining summaries on mid-enrichment WAF while still rethrowing LokalnieAuthError', async () => {
    const searchHtml = buildSyntheticSearchHtml({
      totalCount: 3,
      hasNextPage: false,
      items: [
        { id: 'offer-a', slug: 'offer-a', title: 'ThinkPad T480 A', pricePln: 500 },
        { id: 'offer-b', slug: 'offer-b', title: 'ThinkPad T480 B', pricePln: 550 },
        { id: 'offer-c', slug: 'offer-c', title: 'ThinkPad T480 C', pricePln: 600 },
      ],
    });
    const offerHtml = await readFixture('oferta-buy-now.html');

    const requestedUrls: string[] = [];
    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      requestedUrls.push(url);
      if (url.includes('/oferty/')) {
        return { statusCode: 200, headers: {}, body: searchHtml };
      }
      if (url.includes('/oferta/offer-a')) {
        return { statusCode: 200, headers: {}, body: offerHtml };
      }
      if (url.includes('/oferta/offer-b')) {
        return { statusCode: 429, headers: {}, body: 'allegrocaptcha challenge' };
      }
      throw new Error(`Unexpected detail request after WAF: ${url}`);
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const res = await adapter.searchListings({
      query: 'thinkpad',
      includeDetails: true,
      limit: 3,
    });

    expect(res.partial).toBe(true);
    expect(res.wafError).toMatchObject({
      error: true,
      code: 'LOKALNIE_WAF_BLOCKED',
      statusCode: 429,
    });
    expect(res.returnedCount).toBe(3);
    // First item was enriched with description; items 2 and 3 remain summaries; item 3 was never fetched
    expect('description' in res.listings[0]!).toBe(true);
    expect('description' in res.listings[1]!).toBe(false);
    expect(res.listings[1]?.id).toBe('offer-b');
    expect(res.listings[2]?.id).toBe('offer-c');
    expect(requestedUrls.some((u) => u.includes('/oferta/offer-c'))).toBe(false);

    // LokalnieAuthError during enrichment must still rethrow (never swallowed into partial)
    const authRequester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: searchHtml,
    });
    const authAdapter = new LokalnieAdapter({ httpClient: createClient(authRequester) });
    vi.spyOn(authAdapter, 'getListingDetails').mockRejectedValueOnce(
      new LokalnieAuthError('Auth failed')
    );
    await expect(
      authAdapter.searchListings({ query: 'thinkpad', includeDetails: true, limit: 2 })
    ).rejects.toThrow(LokalnieAuthError);
  });

  it('preserves partial batch results on mid-batch WAF (both basic and full), throws on query #1 WAF, and handles single-query keyword totalCountScope', async () => {
    const htmlByQuery: Record<string, string> = {
      q1: buildSyntheticSearchHtml({
        totalCount: 3,
        hasNextPage: false,
        items: [
          { id: 'q1-1', title: 'Dock Q1 Alpha', pricePln: 300 },
          { id: 'q1-2', title: 'Dock Q1 Uszkodzony', pricePln: 100 },
          { id: 'q1-3', title: 'Dock Q1 Beta', pricePln: 350 },
        ],
      }),
      q2: buildSyntheticSearchHtml({
        totalCount: 2,
        hasNextPage: false,
        items: [
          { id: 'q2-1', title: 'Dock Q2 Gamma', pricePln: 400 },
          { id: 'q2-2', title: 'Dock Q2 Delta', pricePln: 450 },
        ],
      }),
      large: buildSyntheticSearchHtml({
        totalCount: 95,
        hasNextPage: true,
        items: [
          { id: 'l-1', title: 'Dock Large 1', pricePln: 300 },
          { id: 'l-2', title: 'Dock Large Uszkodzony', pricePln: 100 },
        ],
      }),
    };

    const requestedQueries: string[] = [];
    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      const q = decodeURIComponent(url.split('/oferty/q/')[1] ?? '');
      requestedQueries.push(q);
      if (q === 'q3' || q === 'fail_first') {
        return { statusCode: 429, headers: {}, body: 'allegrocaptcha blocked' };
      }
      if (htmlByQuery[q]) {
        return { statusCode: 200, headers: {}, body: htmlByQuery[q]! };
      }
      throw new Error(`Unexpected query fetched after WAF: ${q}`);
    });

    const server = new McpServer({ name: 'batch-waf-test', version: '0.1.0' });
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    registerSearchTools(server, adapter, { mode: 'full' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'batch-waf-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      // 1. Single-query exclude_terms reports accurate post-filter totalCount & filtered_exact
      const singleRes = await client.callTool({
        name: 'search_listings',
        arguments: { query: 'q1', exclude_terms: ['uszkodzony'], limit: 10 },
      });
      expect(singleRes.isError).toBeFalsy();
      const singleBody = JSON.parse(
        (singleRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(singleBody.totalCount).toBe(2);
      expect(singleBody.upstreamTotalCount).toBe(3);
      expect(singleBody.totalCountScope).toBe('filtered_exact');
      expect(singleBody.returnedCount).toBe(2);

      // 1b. Single-query exclude_terms on larger upstream set -> filtered_window
      const largeSingleRes = await client.callTool({
        name: 'search_listings',
        arguments: { query: 'large', exclude_terms: ['uszkodzony'], limit: 10 },
      });
      expect(largeSingleRes.isError).toBeFalsy();
      const largeSingleBody = JSON.parse(
        (largeSingleRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(largeSingleBody.totalCount).toBe(1);
      expect(largeSingleBody.upstreamTotalCount).toBe(95);
      expect(largeSingleBody.totalCountScope).toBe('filtered_window');

      // 1c. Single-query without filters keeps output unchanged (omits upstreamTotalCount/totalCountScope)
      const plainSingleRes = await client.callTool({
        name: 'search_listings_basic',
        arguments: { query: 'q2', limit: 10 },
      });
      expect(plainSingleRes.isError).toBeFalsy();
      const plainSingleBody = JSON.parse(
        (plainSingleRes.content as Array<{ text: string }>)[0]!.text
      ) as BasicSearchResult;
      expect(plainSingleBody.totalCount).toBe(2);
      expect(plainSingleBody.upstreamTotalCount).toBeUndefined();
      expect(plainSingleBody.totalCountScope).toBeUndefined();

      // 2. Mid-batch WAF on query #3 preserves queries #1 and #2, skips query #4
      requestedQueries.length = 0;
      const partialBasic = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['q1', 'q2', 'q3', 'q4'],
          exclude_terms: ['uszkodzony'],
          limit: 10,
        },
      });
      expect(partialBasic.isError).toBeFalsy();
      const basicBody = JSON.parse(
        (partialBasic.content as Array<{ text: string }>)[0]!.text
      ) as BasicSearchResult;
      expect(basicBody.partial).toBe(true);
      expect(basicBody.completedQueries).toEqual(['q1', 'q2']);
      expect(basicBody.failedQuery).toBe('q3');
      expect(basicBody.skippedQueries).toEqual(['q4']);
      expect(basicBody.wafError).toMatchObject({ code: 'LOKALNIE_WAF_BLOCKED', statusCode: 429 });
      expect(basicBody.returnedCount).toBe(4);
      expect(basicBody.totalCount).toBe(4);
      expect(basicBody.upstreamTotalCount).toBe(5);
      expect(basicBody.totalCountScope).toBe('filtered_window');
      expect(basicBody.queryBreakdown).toEqual([
        { query: 'q1', status: 'ok', upstreamTotalCount: 3, matchedCount: 2, returnedCount: 2 },
        { query: 'q2', status: 'ok', upstreamTotalCount: 2, matchedCount: 2, returnedCount: 2 },
        { query: 'q3', status: 'waf_blocked', matchedCount: 0, returnedCount: 0 },
        { query: 'q4', status: 'skipped', matchedCount: 0, returnedCount: 0 },
      ]);
      // Query #4 must never have been requested
      expect(requestedQueries).toEqual(['q1', 'q2', 'q3']);

      // 3. WAF on query #1 must return isError: true (no partial data to preserve)
      const failFirst = await client.callTool({
        name: 'search_listings',
        arguments: { queries: ['fail_first', 'q2'], limit: 10 },
      });
      expect(failFirst.isError).toBe(true);
      expect((failFirst.content as Array<{ text: string }>)[0]!.text).toContain(
        'LOKALNIE_WAF_BLOCKED'
      );
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('stops batching and propagates partial+wafError when a sub-query returns partial mid-enrichment WAF', async () => {
    const q1Html = buildSyntheticSearchHtml({
      totalCount: 2,
      hasNextPage: false,
      items: [
        { id: 'e-1', slug: 'e-1', title: 'Item E1', pricePln: 100 },
        { id: 'e-2', slug: 'e-2', title: 'Item E2', pricePln: 200 },
      ],
    });
    const offerHtml = await readFixture('oferta-buy-now.html');
    const seenUrls: string[] = [];

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      seenUrls.push(url);
      if (url.includes('/oferty/q/first')) {
        return { statusCode: 200, headers: {}, body: q1Html };
      }
      if (url.includes('/oferta/e-1')) {
        return { statusCode: 200, headers: {}, body: offerHtml };
      }
      if (url.includes('/oferta/e-2')) {
        return { statusCode: 429, headers: {}, body: 'allegrocaptcha' };
      }
      throw new Error(`Should not request ${url}`);
    });

    const server = new McpServer({ name: 'partial-sub-test', version: '0.1.0' });
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    registerSearchTools(server, adapter, { mode: 'full' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'partial-sub-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      const res = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['first', 'second', 'third'],
          include_details: true,
          limit: 10,
        },
      });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse(
        (res.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(body.partial).toBe(true);
      expect(body.completedQueries).toEqual(['first']);
      expect(body.skippedQueries).toEqual(['second', 'third']);
      expect(body.wafError).toMatchObject({ code: 'LOKALNIE_WAF_BLOCKED' });
      expect(body.queryBreakdown).toEqual([
        { query: 'first', status: 'ok', upstreamTotalCount: 2, matchedCount: 2, returnedCount: 2 },
        { query: 'second', status: 'skipped', matchedCount: 0, returnedCount: 0 },
        { query: 'third', status: 'skipped', matchedCount: 0, returnedCount: 0 },
      ]);
      expect(seenUrls.some((u) => u.includes('/oferty/q/second'))).toBe(false);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('interleaves multi-query results round-robin under relevance and enforces per_query_limit fairness under price_asc with accurate queryBreakdown', async () => {
    const htmlByQuery: Record<string, string> = {
      generic: buildSyntheticSearchHtml({
        totalCount: 50,
        hasNextPage: false,
        items: [
          { id: 'g-1', title: 'Generic 1', pricePln: 90 },
          { id: 'g-2', title: 'Generic 2', pricePln: 50 },
          { id: 'g-3', title: 'Generic 3', pricePln: 70 },
          { id: 'g-4', title: 'Generic 4', pricePln: 60 },
          { id: 'g-5', title: 'Generic 5', pricePln: 80 },
        ],
      }),
      niche_a: buildSyntheticSearchHtml({
        totalCount: 12,
        hasNextPage: false,
        items: [
          { id: 'g-1', title: 'Generic 1 (duplicate)', pricePln: 90 },
          { id: 'a-1', title: 'Niche A 1', pricePln: 250 },
          { id: 'a-2', title: 'Niche A 2', pricePln: 200 },
          { id: 'a-3', title: 'Niche A 3', pricePln: 300 },
        ],
      }),
      niche_b: buildSyntheticSearchHtml({
        totalCount: 5,
        hasNextPage: false,
        items: [
          { id: 'b-1', title: 'Niche B 1', pricePln: 600 },
          { id: 'b-2', title: 'Niche B 2', pricePln: 500 },
        ],
      }),
    };

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const q = decodeURIComponent(String(opts.url).split('/oferty/q/')[1] ?? '');
      return { statusCode: 200, headers: {}, body: htmlByQuery[q]! };
    });

    const server = new McpServer({ name: 'fair-batch-test', version: '0.1.0' });
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    registerSearchTools(server, adapter, { mode: 'full' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'fair-batch-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      // 1. Round-robin interleaving under sort_by: 'relevance' with deduplication credit
      const relRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['generic', 'niche_a', 'niche_b'],
          sort_by: 'relevance',
          limit: 6,
        },
      });
      expect(relRes.isError).toBeFalsy();
      const relBody = JSON.parse(
        (relRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;

      // Rank 0: g-1 (generic), g-1 skipped (dup from niche_a), b-1 (niche_b)
      // Rank 1: g-2 (generic), a-1 (niche_a), b-2 (niche_b)
      // Rank 2: g-3 (generic) -> sliced to 6: [g-1, b-1, g-2, a-1, b-2, g-3]
      expect(relBody.listings.map((l) => l.id)).toEqual([
        'g-1',
        'b-1',
        'g-2',
        'a-1',
        'b-2',
        'g-3',
      ]);
      expect(relBody.queryBreakdown).toEqual([
        { query: 'generic', status: 'ok', upstreamTotalCount: 50, matchedCount: 5, returnedCount: 3 },
        { query: 'niche_a', status: 'ok', upstreamTotalCount: 12, matchedCount: 4, returnedCount: 1 },
        { query: 'niche_b', status: 'ok', upstreamTotalCount: 5, matchedCount: 2, returnedCount: 2 },
      ]);
      const sumReturned = relBody.queryBreakdown!.reduce((s, b) => s + b.returnedCount, 0);
      expect(sumReturned).toBe(relBody.returnedCount);

      // 2. per_query_limit fairness under sort_by: 'price_asc' on search_listings_basic
      const priceRes = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['generic', 'niche_a', 'niche_b'],
          sort_by: 'price_asc',
          per_query_limit: 2,
          limit: 6,
        },
      });
      expect(priceRes.isError).toBeFalsy();
      const priceBody = JSON.parse(
        (priceRes.content as Array<{ text: string }>)[0]!.text
      ) as BasicSearchResult;

      // Each bucket sorts by price_asc before slicing to per_query_limit=2:
      // generic -> [g-2 (50), g-4 (60)]
      // niche_a -> [g-1 (90), a-2 (200)] (g-1 is NOT in generic's top 2 so both survive!)
      // niche_b -> [b-2 (500), b-1 (600)]
      expect(priceBody.listings.map((l) => l.id)).toEqual([
        'g-2',
        'g-4',
        'g-1',
        'a-2',
        'b-2',
        'b-1',
      ]);
      expect(priceBody.queryBreakdown).toEqual([
        { query: 'generic', status: 'ok', upstreamTotalCount: 50, matchedCount: 5, returnedCount: 2 },
        { query: 'niche_a', status: 'ok', upstreamTotalCount: 12, matchedCount: 4, returnedCount: 2 },
        { query: 'niche_b', status: 'ok', upstreamTotalCount: 5, matchedCount: 2, returnedCount: 2 },
      ]);
      expect(priceBody.totalCount).toBe(50);
      expect(priceBody.upstreamTotalCount).toBeUndefined();
      expect(priceBody.totalCountScope).toBeUndefined();
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('rethrows LokalnieWafError from LokalnieAdapter.searchListings on page 1 failure', async () => {
    const requester = vi.fn<HttpRequester>().mockRejectedValue(
      new LokalnieWafError('https://allegrolokalnie.pl/oferty/q/rtx', 429, 'Blocked', 30_000)
    );
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    await expect(adapter.searchListings({ query: 'rtx' })).rejects.toThrow(LokalnieWafError);
  });

  it('recovers partial page-1 listings on mid-pagination WAF, marks offset>0 and missing-nav overflow as filtered_window', async () => {
    const page1Items = Array.from({ length: 60 }, (_, idx) => ({
      id: `p1-${idx + 1}`,
      title: `ThinkPad T480 #${idx + 1}`,
      pricePln: 500 + idx,
    }));
    const page1Html = buildSyntheticSearchHtml({
      totalCount: 120,
      hasNextPage: true,
      page: 1,
      items: page1Items,
    });
    const noNavHtml = `
      <html><body>
        <div class="mlc-listing__offer-count">
          <span class="mlc-listing__offer-count__number">40</span> ogłoszeń
        </div>
        <article class="mlc-itembox__container">
          <a class="mlc-card" href="https://allegrolokalnie.pl/oferta/n-1" data-card-analytics-click="n-1">
            <h3 class="mlc-itembox__title">ThinkPad X1 Carbon</h3>
            <span class="mlc-itembox__offer-type mlc-itembox__offer-type--buy_now">Kup teraz</span>
            <div class="mlc-itembox__price"><span class="ml-offer-price">900 zł</span></div>
          </a>
        </article>
      </body></html>
    `;

    // 1. Mid-pagination WAF on page 2 preserves page 1 items with partial+wafError+filtered_window
    const seenPages: number[] = [];
    const midPageRequester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const sp = opts.searchParams as Record<string, unknown> | undefined;
      const page = Number(sp?.page ?? 1);
      seenPages.push(page);
      if (page === 1) {
        return { statusCode: 200, headers: {}, body: page1Html };
      }
      return { statusCode: 429, headers: {}, body: 'allegrocaptcha blocked' };
    });
    const midAdapter = new LokalnieAdapter({ httpClient: createClient(midPageRequester) });
    const midRes = await midAdapter.searchListings({
      query: 'thinkpad',
      titleOnly: true,
      limit: 40, // needsExtraHeadroom -> fetchWindow=80 -> 2 pages
    });
    expect(seenPages).toEqual([1, 2]);
    expect(midRes.partial).toBe(true);
    expect(midRes.wafError).toMatchObject({ code: 'LOKALNIE_WAF_BLOCKED', statusCode: 429 });
    expect(midRes.returnedCount).toBe(40);
    expect(midRes.totalCount).toBe(60);
    expect(midRes.upstreamTotalCount).toBe(120);
    expect(midRes.totalCountScope).toBe('filtered_window');

    // 2. offset > 0 on a single-page result still produces filtered_window
    const smallSinglePage = buildSyntheticSearchHtml({
      totalCount: 5,
      hasNextPage: false,
      items: [
        { id: 'o-1', title: 'ThinkPad 1', pricePln: 500 },
        { id: 'o-2', title: 'ThinkPad 2', pricePln: 510 },
        { id: 'o-3', title: 'ThinkPad 3', pricePln: 520 },
      ],
    });
    const offsetRequester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: smallSinglePage,
    });
    const offsetAdapter = new LokalnieAdapter({ httpClient: createClient(offsetRequester) });
    const offsetRes = await offsetAdapter.searchListings({
      query: 'thinkpad',
      titleOnly: true,
      offset: 1,
      limit: 5,
    });
    expect(offsetRes.totalCount).toBe(2);
    expect(offsetRes.totalCountScope).toBe('filtered_window');

    // 3. Missing navigation metadata with rawUpstreamTotalCount > collected.length -> filtered_window
    const noNavRequester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: noNavHtml,
    });
    const noNavAdapter = new LokalnieAdapter({ httpClient: createClient(noNavRequester) });
    const noNavRes = await noNavAdapter.searchListings({
      query: 'thinkpad',
      titleOnly: true,
      limit: 10,
    });
    expect(noNavRes.totalCount).toBe(1);
    expect(noNavRes.upstreamTotalCount).toBe(40);
    expect(noNavRes.totalCountScope).toBe('filtered_window');
  });

  it('guards include_images on partial WAF results, degrades cleanly on image-fetch WAF, keeps multi-query totalCount >= max(matchedCount), and never swallows LokalnieAuthError', async () => {
    const q1ManyMatches = buildSyntheticSearchHtml({
      totalCount: 20,
      hasNextPage: false,
      items: [
        ...Array.from({ length: 15 }, (_, idx) => ({
          id: `m-${idx + 1}`,
          slug: `m-${idx + 1}`,
          title: `ThinkPad Dock ${idx + 1}`,
          pricePln: 300 + idx * 10,
        })),
        ...Array.from({ length: 5 }, (_, idx) => ({
          id: `u-${idx + 1}`,
          slug: `u-${idx + 1}`,
          title: `Unrelated Cable ${idx + 1}`,
          pricePln: 50 + idx,
        })),
      ],
    });
    const q2Empty = buildSyntheticSearchHtml({
      totalCount: 0,
      hasNextPage: false,
      items: [],
    });
    const offerHtml = await readFixture('oferta-buy-now.html');

    let mode: 'title_only' | 'partial_skip_images' | 'image_waf' | 'auth_error_q2' = 'title_only';
    const imageRequests: string[] = [];

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('a.allegroimg.com')) {
        imageRequests.push(url);
        if (mode === 'image_waf') {
          throw new LokalnieWafError(url, 429, 'CDN WAF', 30_000);
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: '',
          rawBody: Buffer.alloc(128, 0xab),
        };
      }
      if (url.includes('/oferta/')) {
        if (mode === 'partial_skip_images' && url.includes('/oferta/m-2')) {
          return { statusCode: 429, headers: {}, body: 'allegrocaptcha blocked' };
        }
        return { statusCode: 200, headers: {}, body: offerHtml };
      }
      const q = decodeURIComponent(url.split('/oferty/q/')[1] ?? '');
      if (q === 'thinkpad') {
        return { statusCode: 200, headers: {}, body: q1ManyMatches };
      }
      if (q === 'niche_empty') {
        return { statusCode: 200, headers: {}, body: q2Empty };
      }
      if (q === 'auth_fail' && mode === 'auth_error_q2') {
        throw new LokalnieAuthError('Session expired during batch');
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const server = new McpServer({ name: 'verifier-edge-test', version: '0.1.0' });
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    registerSearchTools(server, adapter, { mode: 'full' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'verifier-edge-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      // 1. Multi-query title_only with limit smaller than sub-query matches:
      // totalCount >= max(matchedCount), upstreamTotalCount >= totalCount, filtered_window
      mode = 'title_only';
      const titleRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['thinkpad', 'niche_empty'],
          title_only: true,
          limit: 5,
        },
      });
      expect(titleRes.isError).toBeFalsy();
      const titleBody = JSON.parse(
        (titleRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(titleBody.queryBreakdown).toEqual([
        { query: 'thinkpad', status: 'ok', upstreamTotalCount: 20, matchedCount: 15, returnedCount: 5 },
        { query: 'niche_empty', status: 'ok', upstreamTotalCount: 0, matchedCount: 0, returnedCount: 0 },
      ]);
      expect(titleBody.totalCount).toBe(15);
      expect(titleBody.upstreamTotalCount).toBe(20);
      expect(titleBody.totalCountScope).toBe('filtered_window');
      expect(titleBody.returnedCount).toBe(5);

      // 2. include_images: true skips image downloads when partial+wafError is already set
      mode = 'partial_skip_images';
      imageRequests.length = 0;
      const skipImgRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad',
          include_images: true,
          limit: 3,
        },
      });
      expect(skipImgRes.isError).toBeFalsy();
      const skipImgBody = JSON.parse(
        (skipImgRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(skipImgBody.partial).toBe(true);
      expect(skipImgBody.wafError).toMatchObject({ code: 'LOKALNIE_WAF_BLOCKED' });
      expect(imageRequests).toHaveLength(0);

      // 3. include_images: true degrades cleanly to partial+wafError when image download throws LokalnieWafError
      // Need a fresh adapter/client whose WAF circuit breaker is not tripped from step 2
      const imgServer = new McpServer({ name: 'img-waf-test', version: '0.1.0' });
      const imgAdapter = new LokalnieAdapter({ httpClient: createClient(requester) });
      registerSearchTools(imgServer, imgAdapter, { mode: 'full' });
      const [icT, isT] = InMemoryTransport.createLinkedPair();
      const imgClient = new Client({ name: 'img-waf-client', version: '0.1.0' });
      await Promise.all([imgServer.connect(isT), imgClient.connect(icT)]);
      try {
        mode = 'image_waf';
        imageRequests.length = 0;
        const imgWafRes = await imgClient.callTool({
          name: 'search_listings',
          arguments: {
            query: 'thinkpad',
            include_images: true,
            limit: 1,
          },
        });
        expect(imgWafRes.isError).toBeFalsy();
        const imgWafBody = JSON.parse(
          (imgWafRes.content as Array<{ text: string }>)[0]!.text
        ) as NormalizedSearchResult;
        expect(imgWafBody.partial).toBe(true);
        expect(imgWafBody.wafError).toMatchObject({ code: 'LOKALNIE_WAF_BLOCKED' });
        expect(imgWafBody.returnedCount).toBe(1);
        expect(imageRequests.length).toBeGreaterThanOrEqual(1);

        // 4. Multi-query LokalnieAuthError on query >= 2 is NEVER swallowed into partial
        mode = 'auth_error_q2';
        const authErrRes = await imgClient.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['thinkpad', 'auth_fail'],
            limit: 5,
          },
        });
        expect(authErrRes.isError).toBe(true);
        expect((authErrRes.content as Array<{ text: string }>)[0]!.text).toContain(
          'LOKALNIE_AUTH_ERROR'
        );
      } finally {
        await imgClient.close().catch(() => undefined);
        await imgServer.close().catch(() => undefined);
      }
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('tracks hasMoreUpstream via WeakMap without extra result fields and raises internal limit clamp to 120', async () => {
    expect(MAX_MULTI_QUERY_SUB_FETCH).toBe(120);
    const page1Items = Array.from({ length: 60 }, (_, idx) => ({
      id: `cap-1-${idx + 1}`,
      title: `ThinkPad Item ${idx + 1}`,
      pricePln: 500 + idx,
    }));
    const page2Items = Array.from({ length: 60 }, (_, idx) => ({
      id: `cap-2-${idx + 1}`,
      title: `ThinkPad Item ${61 + idx}`,
      pricePln: 600 + idx,
    }));

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const page = Number((opts.searchParams as Record<string, unknown> | undefined)?.page ?? 1);
      return {
        statusCode: 200,
        headers: {},
        body: buildSyntheticSearchHtml({
          totalCount: 120,
          hasNextPage: page === 1,
          page,
          items: page === 1 ? page1Items : page2Items,
        }),
      };
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const res = await adapter.searchListings({ query: 'thinkpad', limit: 120 });

    expect(res.limit).toBe(120);
    expect(res.returnedCount).toBe(120);
    expect(getHasMoreUpstream(res)).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(res, 'hasMoreUpstream')).toBe(false);
  });

  it('drops price.amount === null listings when explicit or converted price bounds are set while keeping them without bounds', async () => {
    const html = buildSyntheticSearchHtml({
      totalCount: 4,
      hasNextPage: false,
      items: [
        { id: 'free-1', slug: 'free-1', title: 'ThinkPad Zamiana', pricePln: null },
        { id: 'paid-1', slug: 'paid-1', title: 'ThinkPad 100', pricePln: 100 },
        { id: 'paid-2', slug: 'paid-2', title: 'ThinkPad 500', pricePln: 500 },
        { id: 'paid-3', slug: 'paid-3', title: 'ThinkPad 900', pricePln: 900 },
      ],
    });

    const requester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: html,
    });
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });

    // Without price bounds (even with target currency conversion), amount === null stays
    const unbounded = await adapter.searchListings({
      query: 'thinkpad',
      currency: 'EUR',
      limit: 10,
    });
    expect(unbounded.listings.map((l) => l.id)).toEqual(['free-1', 'paid-1', 'paid-2', 'paid-3']);

    // minPrice: 0 in PLN drops amount === null
    const minZeroPln = await adapter.searchListings({
      query: 'thinkpad',
      minPrice: 0,
      limit: 10,
    });
    expect(minZeroPln.listings.map((l) => l.id)).toEqual(['paid-1', 'paid-2', 'paid-3']);
    expect(minZeroPln.totalCount).toBe(3);
    expect(minZeroPln.upstreamTotalCount).toBe(4);

    // maxPrice in PLN drops amount === null
    const maxOnlyPln = await adapter.searchListings({
      query: 'thinkpad',
      maxPrice: 500,
      limit: 10,
    });
    expect(maxOnlyPln.listings.map((l) => l.id)).toEqual(['paid-1', 'paid-2']);

    // minPrice: 0 with foreign currency drops amount === null
    const minZeroEur = await adapter.searchListings({
      query: 'thinkpad',
      minPrice: 0,
      currency: 'EUR',
      limit: 10,
    });
    expect(minZeroEur.listings.map((l) => l.id)).toEqual(['paid-1', 'paid-2', 'paid-3']);
  });

  it('rejects non-empty regionId in searchListings with INVALID_PARAMETERS', async () => {
    const requester = vi.fn<HttpRequester>();
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });

    await expect(
      adapter.searchListings({ query: 'thinkpad', regionId: 14 })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof LokalnieError && err.code === 'INVALID_PARAMETERS'
    );
    await expect(
      adapter.searchListings({ query: 'thinkpad', regionId: 'mazowieckie' })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof LokalnieError && err.code === 'INVALID_PARAMETERS'
    );
    expect(requester).not.toHaveBeenCalled();
  });

  it('deduplicates repeated listing IDs across pages in both searchListings and getSellerListings', async () => {
    const searchPage1 = buildSyntheticSearchHtml({
      totalCount: 4,
      hasNextPage: true,
      page: 1,
      items: [
        ...Array.from({ length: 59 }, (_, idx) => ({
          id: `s-${idx + 1}`,
          title: `Item ${idx + 1}`,
          pricePln: 100 + idx,
        })),
        { id: 'dup-slot', title: 'Promoted Shifted Item', pricePln: 200, promoted: true },
      ],
    });
    const searchPage2 = buildSyntheticSearchHtml({
      totalCount: 4,
      hasNextPage: false,
      page: 2,
      items: [
        { id: 'dup-slot', title: 'Promoted Shifted Item', pricePln: 200 },
        { id: 's-61', title: 'Item 61', pricePln: 300 },
      ],
    });

    const sellerPage1 = buildSyntheticSearchHtml({
      totalCount: 61,
      hasNextPage: true,
      page: 1,
      items: [
        ...Array.from({ length: 59 }, (_, idx) => ({
          id: `u-${idx + 1}`,
          title: `Seller Item ${idx + 1}`,
          pricePln: 100 + idx,
        })),
        { id: 'seller-dup', title: 'Seller Shifted Item', pricePln: 250 },
      ],
    });
    const sellerPage2 = buildSyntheticSearchHtml({
      totalCount: 61,
      hasNextPage: false,
      page: 2,
      items: [
        { id: 'seller-dup', title: 'Seller Shifted Item', pricePln: 250 },
        { id: 'u-61', title: 'Seller Item 61', pricePln: 350 },
      ],
    });

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      const page = Number((opts.searchParams as Record<string, unknown> | undefined)?.page ?? 1);
      if (url.includes('/uzytkownik/')) {
        return { statusCode: 200, headers: {}, body: page === 1 ? sellerPage1 : sellerPage2 };
      }
      return { statusCode: 200, headers: {}, body: page === 1 ? searchPage1 : searchPage2 };
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });

    const searchRes = await adapter.searchListings({ query: 'item', limit: 70 });
    const searchIds = searchRes.listings.map((l) => l.id);
    expect(searchIds).toHaveLength(61);
    expect(searchIds.filter((id) => id === 'dup-slot')).toHaveLength(1);

    const sellerRes = await adapter.getSellerListings({
      userId: 'polo08',
      offset: 58,
      limit: 5,
    });
    const sellerIds = sellerRes.listings.map((l) => l.id);
    expect(sellerIds).toEqual(['u-59', 'seller-dup', 'u-61']);
  });

  it('uses BinaryId! in COMPANY_DETAILS_QUERY, resolves seller UUID from first offer, handles GraphQL errors, rethrows WAF, and degrades cleanly on 404 offer page', async () => {
    const sellerHtml = await readFixture('uzytkownik-listings.html');
    const offerHtml = await readFixture('oferta-buy-now.html');
    const sellerUuid = '539c6829-5e0a-4451-9f67-ee83de9a329d';

    const graphqlCalls: Array<{ query: string; variables: Record<string, unknown> }> = [];
    let scenario: 'success' | 'gql_errors' | 'offer_404' | 'offer_waf' | 'gql_waf' = 'success';

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/uzytkownik/')) {
        return { statusCode: 200, headers: {}, body: sellerHtml };
      }
      if (url.includes('/oferta/')) {
        if (scenario === 'offer_404') {
          throw new LokalnieApiError('Not found', 404, url, 'Not found');
        }
        if (scenario === 'offer_waf') {
          throw new LokalnieWafError(url, 429, 'Blocked', 30_000);
        }
        return { statusCode: 200, headers: {}, body: offerHtml };
      }
      if (url.endsWith('/mobile_api')) {
        const body = JSON.parse(String(opts.body ?? '{}')) as {
          query: string;
          variables: Record<string, unknown>;
        };
        graphqlCalls.push(body);
        if (scenario === 'gql_waf') {
          throw new LokalnieWafError(url, 429, 'Blocked', 30_000);
        }
        if (scenario === 'gql_errors') {
          return {
            statusCode: 200,
            headers: {},
            body: JSON.stringify({
              data: { userCompanyInfo: { name: 'Should Be Ignored' } },
              errors: [{ message: 'Variable $userId invalid' }],
            }),
          };
        }
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify({
            data: {
              userCompanyInfo: {
                name: 'Example Sp. z o.o.',
                nip: '1234567890',
                city: 'Warszawa',
              },
            },
          }),
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const prevLogLevel = process.env.LOKALNIE_LOG_LEVEL;
    process.env.LOKALNIE_LOG_LEVEL = 'warn';
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      // 1. Username handle resolves seller UUID from first offer and sends BinaryId!
      scenario = 'success';
      const okRes = await adapter.getSellerListings({
        userId: 'polo08',
        includeCompanyInfo: true,
      });
      expect(okRes.listings).toHaveLength(4);
      expect(okRes.sellerCompanyInfo).toMatchObject({ name: 'Example Sp. z o.o.', nip: '1234567890' });
      expect(graphqlCalls[0]?.query).toContain('$userId: BinaryId!');
      expect(graphqlCalls[0]?.variables).toEqual({ userId: sellerUuid });

      // 2. Direct UUID handle skips offer fetch and passes UUID directly
      graphqlCalls.length = 0;
      const directUuidRes = await adapter.getSellerListings({
        userId: sellerUuid,
        includeCompanyInfo: true,
      });
      expect(directUuidRes.sellerCompanyInfo).toMatchObject({ name: 'Example Sp. z o.o.' });
      expect(graphqlCalls[0]?.variables).toEqual({ userId: sellerUuid });

      // 3. GraphQL errors log warning and do NOT assign sellerCompanyInfo
      scenario = 'gql_errors';
      stderrSpy.mockClear();
      const errRes = await adapter.getSellerListings({
        userId: 'polo08',
        includeCompanyInfo: true,
      });
      expect(errRes.listings).toHaveLength(4);
      expect(errRes.sellerCompanyInfo).toBeUndefined();
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
        'CompanyDetails GraphQL errors'
      );

      // 4. 404 on first offer page logs warning and degrades gracefully without company info
      scenario = 'offer_404';
      stderrSpy.mockClear();
      const notFoundRes = await adapter.getSellerListings({
        userId: 'polo08',
        includeCompanyInfo: true,
      });
      expect(notFoundRes.listings).toHaveLength(4);
      expect(notFoundRes.sellerCompanyInfo).toBeUndefined();
      expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
        'Failed to retrieve CompanyDetails'
      );

      // 5. WAF during offer UUID resolution rethrows
      scenario = 'offer_waf';
      await expect(
        adapter.getSellerListings({ userId: 'polo08', includeCompanyInfo: true })
      ).rejects.toThrow(LokalnieWafError);

      // 6. WAF during CompanyDetails /mobile_api rethrows
      scenario = 'gql_waf';
      await expect(
        adapter.getSellerListings({ userId: sellerUuid, includeCompanyInfo: true })
      ).rejects.toThrow(LokalnieWafError);
    } finally {
      stderrSpy.mockRestore();
      if (prevLogLevel === undefined) {
        delete process.env.LOKALNIE_LOG_LEVEL;
      } else {
        process.env.LOKALNIE_LOG_LEVEL = prevLogLevel;
      }
    }
  });

  it('throws UPSTREAM_API_ERROR on GraphQL errors in suggestLocationsAndCategories without caching failures', async () => {
    const citiesJson = await readFixture('graphql-cities-suggestions.json');
    const searchJson = await readFixture('graphql-search-suggestions.json');

    let failCities = true;
    let failSearch = false;

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const body = JSON.parse(String(opts.body ?? '{}')) as { operationName?: string };
      if (body.operationName === 'citiesSuggestions') {
        if (failCities) {
          return {
            statusCode: 200,
            headers: {},
            body: JSON.stringify({ errors: [{ message: 'Temporary city resolver error' }] }),
          };
        }
        return { statusCode: 200, headers: {}, body: citiesJson };
      }
      if (body.operationName === 'searchSuggestions') {
        if (failSearch) {
          return {
            statusCode: 200,
            headers: {},
            body: JSON.stringify({ errors: [{ message: 'Temporary search resolver error' }] }),
          };
        }
        return { statusCode: 200, headers: {}, body: searchJson };
      }
      throw new Error(`Unexpected operation: ${String(body.operationName)}`);
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });

    // 1. citiesSuggestions error throws UPSTREAM_API_ERROR and is not cached
    await expect(adapter.suggestLocationsAndCategories('Warsz')).rejects.toSatisfy(
      (err: unknown) => err instanceof LokalnieError && err.code === 'UPSTREAM_API_ERROR'
    );

    // 2. searchSuggestions error throws UPSTREAM_API_ERROR and prevents caching both caches
    failCities = false;
    failSearch = true;
    await expect(adapter.suggestLocationsAndCategories('Warsz')).rejects.toSatisfy(
      (err: unknown) => err instanceof LokalnieError && err.code === 'UPSTREAM_API_ERROR'
    );

    // 3. Subsequent retry succeeds cleanly and caches only after full success
    failSearch = false;
    const ok = await adapter.suggestLocationsAndCategories('Warsz');
    expect(ok.locations.length).toBeGreaterThan(0);
    expect(ok.categories.length).toBeGreaterThan(0);

    const callsBeforeCached = requester.mock.calls.length;
    const cached = await adapter.suggestLocationsAndCategories('Warsz');
    expect(cached).toEqual(ok);
    expect(requester.mock.calls.length).toBe(callsBeforeCached);
  });

  it('paginates multi-query searches with offset > 0 without skipping items and enforces sub-query fetch limits', async () => {
    const htmlByQuery: Record<string, string> = {
      alpha: buildSyntheticSearchHtml({
        totalCount: 4,
        hasNextPage: false,
        items: [
          { id: 'a-1', slug: 'a-1', title: 'Alpha 100', pricePln: 100 },
          { id: 'a-2', slug: 'a-2', title: 'Alpha 300', pricePln: 300 },
          { id: 'a-3', slug: 'a-3', title: 'Alpha 500', pricePln: 500 },
          { id: 'a-4', slug: 'a-4', title: 'Alpha 700', pricePln: 700 },
        ],
      }),
      beta: buildSyntheticSearchHtml({
        totalCount: 4,
        hasNextPage: false,
        items: [
          { id: 'b-1', slug: 'b-1', title: 'Beta 200', pricePln: 200 },
          { id: 'b-2', slug: 'b-2', title: 'Beta 400', pricePln: 400 },
          { id: 'b-3', slug: 'b-3', title: 'Beta 600', pricePln: 600 },
          { id: 'b-4', slug: 'b-4', title: 'Beta 800', pricePln: 800 },
        ],
      }),
    };

    const offerRequests: string[] = [];
    const searchPagesRequested: Array<{ query: string; page: number }> = [];

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/oferta/')) {
        const slug = url.split('/oferta/')[1]!;
        offerRequests.push(slug);
        return {
          statusCode: 200,
          headers: {},
          body: `<html><head><link rel="canonical" href="https://allegrolokalnie.pl/oferta/${slug}" /></head><body><h1>${slug}</h1><div data-offer-analytics='{"offerId":"${slug}","offer_type":"buy_now"}'></div><span class="ml-offer-price">100 zł</span><div class="mlc-offer__description"><p>OK</p></div></body></html>`,
        };
      }
      const q = decodeURIComponent(url.split('/oferty/q/')[1] ?? '');
      const page = Number((opts.searchParams as Record<string, unknown> | undefined)?.page ?? 1);
      searchPagesRequested.push({ query: q, page });
      return { statusCode: 200, headers: {}, body: htmlByQuery[q]! };
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const searchSpy = vi.spyOn(adapter, 'searchListings');

    const server = new McpServer({ name: 'multi-offset-test', version: '0.1.0' });
    registerSearchTools(server, adapter, { mode: 'full' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'multi-offset-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      // 1. Disjoint page 1 (offset=0, limit=3) and page 2 (offset=3, limit=3) across sorted merged results
      const page1Res = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['alpha', 'beta'],
          sort_by: 'price_asc',
          offset: 0,
          limit: 3,
        },
      });
      const page1Body = JSON.parse(
        (page1Res.content as Array<{ text: string }>)[0]!.text
      ) as BasicSearchResult;
      expect(page1Body.listings.map((l) => l.id)).toEqual(['a-1', 'b-1', 'a-2']);

      searchSpy.mockClear();
      searchPagesRequested.length = 0;

      const page2Res = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['alpha', 'beta'],
          sort_by: 'price_asc',
          offset: 3,
          limit: 3,
        },
      });
      const page2Body = JSON.parse(
        (page2Res.content as Array<{ text: string }>)[0]!.text
      ) as BasicSearchResult;
      expect(page2Body.listings.map((l) => l.id)).toEqual(['b-2', 'a-3', 'b-3']);
      expect(page2Body.returnedCount).toBe(3);
      expect(page2Body.queryBreakdown).toEqual([
        { query: 'alpha', status: 'ok', upstreamTotalCount: 4, matchedCount: 4, returnedCount: 1 },
        { query: 'beta', status: 'ok', upstreamTotalCount: 4, matchedCount: 4, returnedCount: 2 },
      ]);
      // Sub-queries always start at offset 0 and fetch offset + limit = 6
      expect(searchSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ query: 'alpha', offset: 0, limit: 6 })
      );
      expect(searchSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ query: 'beta', offset: 0, limit: 6 })
      );
      expect(searchPagesRequested.every((r) => r.page === 1)).toBe(true);

      // 2. per_query_limit with offset > 0: include_details=false uses max(offset+limit, per_query_limit)
      searchSpy.mockClear();
      const noDetailsPerQuery = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['alpha', 'beta'],
          per_query_limit: 4,
          offset: 1,
          limit: 2,
          include_details: false,
        },
      });
      expect(noDetailsPerQuery.isError).toBeFalsy();
      expect(searchSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ query: 'alpha', offset: 0, limit: 4 })
      );

      // 3. per_query_limit with offset > 0: include_details=true caps at min(offset+limit, per_query_limit)
      searchSpy.mockClear();
      offerRequests.length = 0;
      const withDetailsPerQuery = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['alpha', 'beta'],
          per_query_limit: 2,
          offset: 2,
          limit: 2,
          include_details: true,
        },
      });
      expect(withDetailsPerQuery.isError).toBeFalsy();
      expect(searchSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ query: 'alpha', offset: 0, limit: 2, includeDetails: true })
      );
      expect(offerRequests).toHaveLength(4);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('catches LokalnieWafError during get_listing_details image downloads and returns partial details', async () => {
    const offerHtml = await readFixture('oferta-buy-now.html');
    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/oferta/')) {
        return { statusCode: 200, headers: {}, body: offerHtml };
      }
      if (url.includes('a.allegroimg.com')) {
        return { statusCode: 429, headers: { 'retry-after': '30' }, body: 'allegrocaptcha' };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const server = new McpServer({ name: 'detail-img-waf-test', version: '0.1.0' });
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    registerSearchTools(server, adapter, { mode: 'full' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'detail-img-waf-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      const res = await client.callTool({
        name: 'get_listing_details',
        arguments: {
          listing_id: 'lenovo-thinkpad-t450s-14-hd-i55200u-12gb-ram-sd-256gb',
          include_images: true,
          max_images: 2,
        },
      });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as {
        id: string;
        title: string;
        partial?: boolean;
        wafError?: Record<string, unknown>;
      };
      expect(body.id).toBe('c6b1ec25-ecd6-4736-a1bd-8ef073c6e1c0');
      expect(body.title).toContain('LENOVO Thinkpad T450s');
      expect(body.partial).toBe(true);
      expect(body.wafError).toMatchObject({
        code: 'LOKALNIE_WAF_BLOCKED',
        statusCode: 429,
      });

      // Non-WAF errors during image fetch still rethrow as tool errors
      const nonWafServer = new McpServer({ name: 'detail-img-err-test', version: '0.1.0' });
      const nonWafAdapter = new LokalnieAdapter({
        httpClient: createClient(
          vi.fn<HttpRequester>().mockResolvedValue({ statusCode: 200, headers: {}, body: offerHtml })
        ),
      });
      vi.spyOn(nonWafAdapter, 'fetchListingImageBlocks').mockRejectedValueOnce(
        new LokalnieError('Unexpected image decode failure', 'UPSTREAM_API_ERROR')
      );
      registerSearchTools(nonWafServer, nonWafAdapter, { mode: 'full' });
      const [ecT, esT] = InMemoryTransport.createLinkedPair();
      const errClient = new Client({ name: 'detail-img-err-client', version: '0.1.0' });
      await Promise.all([nonWafServer.connect(esT), errClient.connect(ecT)]);
      try {
        const errRes = await errClient.callTool({
          name: 'get_listing_details',
          arguments: {
            listing_id: 'lenovo-thinkpad-t450s-14-hd-i55200u-12gb-ram-sd-256gb',
            include_images: true,
          },
        });
        expect(errRes.isError).toBe(true);
      } finally {
        await errClient.close().catch(() => undefined);
        await nonWafServer.close().catch(() => undefined);
      }
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('pre-filters by title and caps candidates before include_details enrichment, handles post-enrichment drops, and skips Phase 2 on Phase 1 partial WAF', async () => {
    const buildOffer = (
      id: string,
      title: string,
      description: string,
      pricePln: number | null
    ): string => {
      const analyticsJson = JSON.stringify({
        offerId: id,
        offer_type: 'buy_now',
        ...(pricePln !== null ? { prices: { price_cents: Math.round(pricePln * 100) } } : {}),
      });
      return `
        <html>
          <head><link rel="canonical" href="https://allegrolokalnie.pl/oferta/${id}" /></head>
          <body>
            <h1>${title}</h1>
            <div data-offer-analytics='${analyticsJson}'></div>
            <span class="ml-offer-price">${pricePln === null ? 'Zamiana' : `${pricePln} zł`}</span>
            <div class="mlc-offer__description"><p>${description}</p></div>
          </body>
        </html>
      `;
    };

    const searchQ1 = buildSyntheticSearchHtml({
      totalCount: 5,
      hasNextPage: false,
      items: [
        { id: 't-skip-title', slug: 't-skip-title', title: 'ThinkPad Uszkodzony', pricePln: 200 },
        { id: 't-skip-req', slug: 't-skip-req', title: 'Dell Latitude', pricePln: 500 },
        { id: 't-desc-drop', slug: 't-desc-drop', title: 'ThinkPad T480 Clean Title', pricePln: 600 },
        { id: 't-null-price', slug: 't-null-price', title: 'ThinkPad T480 Good', pricePln: 650 },
        { id: 't-keep', slug: 't-keep', title: 'ThinkPad T480 Extra', pricePln: 700 },
      ],
    });
    const searchQ2 = buildSyntheticSearchHtml({
      totalCount: 1,
      hasNextPage: false,
      items: [{ id: 'q2-keep', slug: 'q2-keep', title: 'ThinkPad X280 Mint', pricePln: 750 }],
    });

    const offerRequests: string[] = [];
    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/oferty/q/thinkpad')) {
        return { statusCode: 200, headers: {}, body: searchQ1 };
      }
      if (url.includes('/oferty/q/x280')) {
        return { statusCode: 200, headers: {}, body: searchQ2 };
      }
      if (url.includes('/oferta/')) {
        const slug = url.split('/oferta/')[1]!;
        offerRequests.push(slug);
        if (slug === 't-desc-drop') {
          return {
            statusCode: 200,
            headers: {},
            body: buildOffer(slug, 'ThinkPad T480 Clean Title', 'Uwaga: sprzęt uszkodzony', 600),
          };
        }
        if (slug === 't-null-price') {
          return {
            statusCode: 200,
            headers: {},
            body: buildOffer(slug, 'ThinkPad T480 Good', 'Sprawny laptop', null),
          };
        }
        return {
          statusCode: 200,
          headers: {},
          body: buildOffer(slug, 'ThinkPad OK', 'Sprawny laptop w dobrym stanie', 700),
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const server = new McpServer({ name: 'pre-enrich-test', version: '0.1.0' });
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    registerSearchTools(server, adapter, { mode: 'full' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'pre-enrich-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      // 1. Single-query: title filtering drops 2, limit=2 caps to [t-desc-drop, t-null-price],
      // Phase 2 fetches only those 2 (never t-skip-title, t-skip-req, or t-keep),
      // post-enrichment drops t-desc-drop (description) and t-null-price (amount===null under min_price).
      offerRequests.length = 0;
      const singleRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad',
          include_details: true,
          require_all_terms: ['thinkpad'],
          exclude_terms: ['uszkodzony'],
          min_price: 100,
          limit: 2,
        },
      });
      expect(singleRes.isError).toBeFalsy();
      const singleBody = JSON.parse(
        (singleRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(offerRequests).toEqual(['t-desc-drop', 't-null-price']);
      expect(singleBody.returnedCount).toBe(0);
      expect(singleBody.totalCount).toBe(1); // 3 title matches - 2 post-enrichment drops
      expect(singleBody.totalCountScope).toBe('filtered_window');

      // 2. Multi-query: post-enrichment drop decrements queryBreakdown[].matchedCount and keeps totalCountScope=filtered_window
      offerRequests.length = 0;
      const multiRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['thinkpad', 'x280'],
          include_details: true,
          require_all_terms: ['thinkpad'],
          exclude_terms: ['uszkodzony'],
          limit: 3,
        },
      });
      expect(multiRes.isError).toBeFalsy();
      const multiBody = JSON.parse(
        (multiRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(offerRequests).toEqual(['t-desc-drop', 'q2-keep', 't-null-price']);
      expect(multiBody.listings.map((l) => l.id)).toEqual(['q2-keep', 't-null-price']);
      expect(multiBody.returnedCount).toBe(2);
      expect(multiBody.totalCountScope).toBe('filtered_window');
      expect(multiBody.queryBreakdown).toEqual([
        { query: 'thinkpad', status: 'ok', upstreamTotalCount: 5, matchedCount: 2, returnedCount: 1 },
        { query: 'x280', status: 'ok', upstreamTotalCount: 1, matchedCount: 1, returnedCount: 1 },
      ]);

      // 3. When Phase 1 returns partial === true (mid-pagination WAF), Phase 2 is skipped completely
      const page1Items = Array.from({ length: 60 }, (_, idx) => ({
        id: `pw-${idx + 1}`,
        slug: `pw-${idx + 1}`,
        title: `ThinkPad Page1 #${idx + 1}`,
        pricePln: 500 + idx,
      }));
      const page1Html = buildSyntheticSearchHtml({
        totalCount: 120,
        hasNextPage: true,
        page: 1,
        items: page1Items,
      });
      const partialOfferRequests: string[] = [];
      const partialRequester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('/oferta/')) {
          partialOfferRequests.push(url);
          throw new Error('Phase 2 should be skipped when Phase 1 is already partial');
        }
        const page = Number((opts.searchParams as Record<string, unknown> | undefined)?.page ?? 1);
        if (page === 1) {
          return { statusCode: 200, headers: {}, body: page1Html };
        }
        return { statusCode: 429, headers: {}, body: 'allegrocaptcha blocked' };
      });

      const pServer = new McpServer({ name: 'phase1-partial-test', version: '0.1.0' });
      const pAdapter = new LokalnieAdapter({ httpClient: createClient(partialRequester) });
      registerSearchTools(pServer, pAdapter, { mode: 'full' });
      const [pcT, psT] = InMemoryTransport.createLinkedPair();
      const pClient = new Client({ name: 'phase1-partial-client', version: '0.1.0' });
      await Promise.all([pServer.connect(psT), pClient.connect(pcT)]);
      try {
        const pRes = await pClient.callTool({
          name: 'search_listings',
          arguments: {
            query: 'thinkpad',
            title_only: true,
            include_details: true,
            exclude_terms: ['uszkodzony'],
            limit: 40, // with title_only=true, Phase 1 fetches pages 1 and 2
          },
        });
        expect(pRes.isError).toBeFalsy();
        const pBody = JSON.parse(
          (pRes.content as Array<{ text: string }>)[0]!.text
        ) as NormalizedSearchResult;
        expect(pBody.partial).toBe(true);
        expect(pBody.wafError).toMatchObject({
          code: 'LOKALNIE_WAF_BLOCKED',
          source: 'upstream',
        });
        expect(pBody.returnedCount).toBe(40);
        expect(partialOfferRequests).toHaveLength(0);
      } finally {
        await pClient.close().catch(() => undefined);
        await pServer.close().catch(() => undefined);
      }

      // 4. Multi-query Phase 1 mid-batch WAF also skips Phase 2 detail enrichment
      const batchPartialOfferRequests: string[] = [];
      const batchPartialRequester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('/oferta/')) {
          batchPartialOfferRequests.push(url);
          throw new Error('Phase 2 should be skipped when multi-query Phase 1 is partial');
        }
        const q = decodeURIComponent(url.split('/oferty/q/')[1] ?? '');
        if (q === 'x280') {
          return { statusCode: 200, headers: {}, body: searchQ2 };
        }
        return { statusCode: 429, headers: {}, body: 'allegrocaptcha blocked' };
      });
      const bpServer = new McpServer({ name: 'batch-phase1-partial-test', version: '0.1.0' });
      const bpAdapter = new LokalnieAdapter({ httpClient: createClient(batchPartialRequester) });
      registerSearchTools(bpServer, bpAdapter, { mode: 'full' });
      const [bpcT, bpsT] = InMemoryTransport.createLinkedPair();
      const bpClient = new Client({ name: 'batch-phase1-partial-client', version: '0.1.0' });
      await Promise.all([bpServer.connect(bpsT), bpClient.connect(bpcT)]);
      try {
        const bpRes = await bpClient.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['x280', 'blocked_q'],
            include_details: true,
            exclude_terms: ['uszkodzony'],
            limit: 5,
          },
        });
        expect(bpRes.isError).toBeFalsy();
        const bpBody = JSON.parse(
          (bpRes.content as Array<{ text: string }>)[0]!.text
        ) as NormalizedSearchResult;
        expect(bpBody.partial).toBe(true);
        expect(bpBody.failedQuery).toBe('blocked_q');
        expect(bpBody.wafError).toMatchObject({
          code: 'LOKALNIE_WAF_BLOCKED',
          source: 'upstream',
        });
        expect(bpBody.returnedCount).toBe(1);
        expect(batchPartialOfferRequests).toHaveLength(0);
      } finally {
        await bpClient.close().catch(() => undefined);
        await bpServer.close().catch(() => undefined);
      }
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('reports filtered_exact when listings.length equals effectiveFetchLimit without hasMoreUpstream and filtered_window when hasMoreUpstream is true', async () => {
    // 20 items exact: limit=10 -> fetchLimit=20 -> listings.length === effectiveFetchLimit (20)
    const twentyItems = Array.from({ length: 20 }, (_, idx) => ({
      id: `ex-${idx + 1}`,
      title: idx < 12 ? `ThinkPad Exact ${idx + 1}` : `ThinkPad Uszkodzony ${idx + 1}`,
      pricePln: 500 + idx,
    }));

    let hasNext = false;
    const requester = vi.fn<HttpRequester>().mockImplementation(async () => ({
      statusCode: 200,
      headers: {},
      body: buildSyntheticSearchHtml({
        totalCount: hasNext ? 40 : 20,
        hasNextPage: hasNext,
        items: twentyItems,
      }),
    }));

    const server = new McpServer({ name: 'exact-boundary-test', version: '0.1.0' });
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    registerSearchTools(server, adapter, { mode: 'full' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'exact-boundary-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      hasNext = false;
      const exactRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad',
          exclude_terms: ['uszkodzony'],
          limit: 10,
        },
      });
      const exactBody = JSON.parse(
        (exactRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(exactBody.totalCount).toBe(12);
      expect(exactBody.returnedCount).toBe(10);
      expect(exactBody.totalCountScope).toBe('filtered_exact');

      hasNext = true;
      const windowRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad',
          exclude_terms: ['uszkodzony'],
          limit: 10,
        },
      });
      const windowBody = JSON.parse(
        (windowRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(windowBody.totalCountScope).toBe('filtered_window');
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('fetches images only for surviving enriched candidates when include_details, exclude_terms, and include_images are combined and degrades cleanly on image WAF', async () => {
    const buildOffer = (id: string, title: string, description: string, photoUrl: string) => {
      const analyticsJson = JSON.stringify({
        offerId: id,
        offer_type: 'buy_now',
        prices: { price_cents: 50_000 },
      });
      const carouselJson = JSON.stringify({
        offerTitle: title,
        items: [{ original: photoUrl }],
      });
      return `
        <html>
          <head><link rel="canonical" href="https://allegrolokalnie.pl/oferta/${id}" /></head>
          <body>
            <h1>${title}</h1>
            <div data-offer-analytics='${analyticsJson}'></div>
            <div data-photo-carousel='${carouselJson}'></div>
            <span class="ml-offer-price">500 zł</span>
            <div class="mlc-offer__description"><p>${description}</p></div>
          </body>
        </html>
      `;
    };

    const searchHtml = buildSyntheticSearchHtml({
      totalCount: 3,
      hasNextPage: false,
      items: [
        { id: 'drop-title', slug: 'drop-title', title: 'ThinkPad Uszkodzony', pricePln: 200 },
        { id: 'drop-desc', slug: 'drop-desc', title: 'ThinkPad Clean Title', pricePln: 500 },
        { id: 'survive-1', slug: 'survive-1', title: 'ThinkPad Sprawny', pricePln: 600 },
      ],
    });

    const offerRequests: string[] = [];
    const imageRequests: string[] = [];
    let imageWaf = false;

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/oferty/q/thinkpad')) {
        return { statusCode: 200, headers: {}, body: searchHtml };
      }
      if (url.includes('/oferta/')) {
        const slug = url.split('/oferta/')[1]!;
        offerRequests.push(slug);
        if (slug === 'drop-desc') {
          return {
            statusCode: 200,
            headers: {},
            body: buildOffer(
              slug,
              'ThinkPad Clean Title',
              'Sprzęt uszkodzony po zalaniu',
              'https://a.allegroimg.com/original/drop-desc.jpg'
            ),
          };
        }
        return {
          statusCode: 200,
          headers: {},
          body: buildOffer(
            slug,
            'ThinkPad Sprawny',
            'W pełni sprawny laptop',
            'https://a.allegroimg.com/original/survive-1.jpg'
          ),
        };
      }
      if (url.includes('a.allegroimg.com')) {
        imageRequests.push(url);
        if (imageWaf) {
          throw new LokalnieWafError(url, 429, 'CDN WAF', 30_000);
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: '',
          rawBody: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const server = new McpServer({ name: 'combined-enrich-img-test', version: '0.1.0' });
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    registerSearchTools(server, adapter, { mode: 'full' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'combined-enrich-img-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      imageWaf = false;
      const okRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad',
          include_details: true,
          include_images: true,
          exclude_terms: ['uszkodzony'],
          limit: 5,
        },
      });
      expect(okRes.isError).toBeFalsy();
      const okContent = okRes.content as Array<{ type: string; text?: string }>;
      const okBody = JSON.parse(okContent[0]!.text!) as NormalizedSearchResult;
      expect(okBody.listings.map((l) => l.id)).toEqual(['survive-1']);
      expect(offerRequests).toEqual(['drop-desc', 'survive-1']);
      expect(imageRequests).toEqual(['https://a.allegroimg.com/original/survive-1.jpg']);
      expect(okContent.filter((c) => c.type === 'image')).toHaveLength(1);

      imageRequests.length = 0;
      offerRequests.length = 0;
      imageWaf = true;
      const wafRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad',
          include_details: true,
          include_images: true,
          exclude_terms: ['uszkodzony'],
          limit: 5,
        },
      });
      expect(wafRes.isError).toBeFalsy();
      const wafContent = wafRes.content as Array<{ type: string; text?: string }>;
      const wafBody = JSON.parse(wafContent[0]!.text!) as NormalizedSearchResult;
      expect(wafBody.listings.map((l) => l.id)).toEqual(['survive-1']);
      expect(wafBody.partial).toBe(true);
      expect(wafBody.wafError).toMatchObject({ code: 'LOKALNIE_WAF_BLOCKED' });
      expect(imageRequests).toEqual(['https://a.allegroimg.com/original/survive-1.jpg']);
      expect(wafContent.filter((c) => c.type === 'image')).toHaveLength(0);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('handles cross-query duplicate IDs with per_query_limit, interleaving, sorting, slicing, and queryBreakdown[].returnedCount when offset > 0', async () => {
    const htmlByQuery: Record<string, string> = {
      alpha: buildSyntheticSearchHtml({
        totalCount: 6,
        hasNextPage: false,
        items: [
          { id: 'shared-1', slug: 'shared-1', title: 'Shared 100', pricePln: 100 },
          { id: 'a-1', slug: 'a-1', title: 'Alpha 200', pricePln: 200 },
          { id: 'a-2', slug: 'a-2', title: 'Alpha 300', pricePln: 300 },
          { id: 'a-3', slug: 'a-3', title: 'Alpha 400', pricePln: 400 },
        ],
      }),
      beta: buildSyntheticSearchHtml({
        totalCount: 5,
        hasNextPage: false,
        items: [
          { id: 'shared-1', slug: 'shared-1', title: 'Shared 100', pricePln: 100 },
          { id: 'b-1', slug: 'b-1', title: 'Beta 150', pricePln: 150 },
          { id: 'b-2', slug: 'b-2', title: 'Beta 250', pricePln: 250 },
          { id: 'b-3', slug: 'b-3', title: 'Beta 350', pricePln: 350 },
        ],
      }),
    };

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const q = decodeURIComponent(String(opts.url).split('/oferty/q/')[1] ?? '');
      return { statusCode: 200, headers: {}, body: htmlByQuery[q]! };
    });

    const server = new McpServer({ name: 'overlap-offset-test', version: '0.1.0' });
    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    registerSearchTools(server, adapter, { mode: 'full' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'overlap-offset-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      // Capped per query to 3: alpha -> [shared-1, a-1, a-2], beta -> [shared-1, b-1, b-2]
      // Dedupe keeps shared-1 attributed to alpha; price_asc sort -> [shared-1(100), b-1(150), a-1(200), b-2(250), a-2(300)]
      // Slice(offset=2, limit=2) -> [a-1, b-2]
      const res = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['alpha', 'beta'],
          per_query_limit: 3,
          sort_by: 'price_asc',
          offset: 2,
          limit: 2,
        },
      });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse(
        (res.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(body.listings.map((l) => l.id)).toEqual(['a-1', 'b-2']);
      expect(body.returnedCount).toBe(2);
      expect(body.queryBreakdown).toEqual([
        { query: 'alpha', status: 'ok', upstreamTotalCount: 6, matchedCount: 4, returnedCount: 1 },
        { query: 'beta', status: 'ok', upstreamTotalCount: 5, matchedCount: 4, returnedCount: 1 },
      ]);

      // Also verify round-robin interleaving + dedupe + offset slicing under sort_by='relevance'
      const relRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['alpha', 'beta'],
          per_query_limit: 3,
          sort_by: 'relevance',
          offset: 1,
          limit: 3,
        },
      });
      expect(relRes.isError).toBeFalsy();
      const relBody = JSON.parse(
        (relRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      // Interleaved & deduped: [shared-1(alpha), a-1(alpha), b-1(beta), a-2(alpha), b-2(beta)]
      // Slice(offset=1, limit=3) -> [a-1, b-1, a-2]
      expect(relBody.listings.map((l) => l.id)).toEqual(['a-1', 'b-1', 'a-2']);
      expect(relBody.returnedCount).toBe(3);
      expect(relBody.queryBreakdown).toEqual([
        { query: 'alpha', status: 'ok', upstreamTotalCount: 6, matchedCount: 4, returnedCount: 2 },
        { query: 'beta', status: 'ok', upstreamTotalCount: 5, matchedCount: 4, returnedCount: 1 },
      ]);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it('degrades cleanly without calling /mobile_api when getSellerListings includeCompanyInfo encounters an allegro.pl offer card or redirect', async () => {
    const allegroPlSellerHtml = `
      <html><body>
        <article class="mlc-itembox__container">
          <a class="mlc-card" href="https://allegro.pl/oferta/commercial-offer-123" data-card-analytics-click="comm-123">
            <h3 class="mlc-itembox__title">Commercial Allegro Offer</h3>
            <div class="mlc-itembox__price"><span class="ml-offer-price">300 zł</span></div>
          </a>
        </article>
      </body></html>
    `;

    const mobileApiCalls: string[] = [];
    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/uzytkownik/')) {
        return { statusCode: 200, headers: {}, body: allegroPlSellerHtml };
      }
      if (url.endsWith('/mobile_api')) {
        mobileApiCalls.push(url);
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const adapter = new LokalnieAdapter({ httpClient: createClient(requester) });
    const res = await adapter.getSellerListings({
      userId: 'polo08',
      includeCompanyInfo: true,
    });

    expect(res.listings).toHaveLength(1);
    expect(res.listings[0]?.url).toBe('https://allegro.pl/oferta/commercial-offer-123');
    expect(res.sellerCompanyInfo).toBeUndefined();
    expect(mobileApiCalls).toHaveLength(0);
  });
});

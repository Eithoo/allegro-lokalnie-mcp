import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LokalnieAdapter } from '../../src/adapters/lokalnie.js';
import { LokalnieHttpClient, type HttpRequester } from '../../src/http/client.js';
import { LokalnieAuthError, LokalnieWafError } from '../../src/http/errors.js';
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
    pricePln: number;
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
      return `
        <article class="mlc-itembox__container">
          <a class="mlc-card" href="https://allegrolokalnie.pl/oferta/${slug}" data-card-analytics-click="${item.id}">
            <h3 class="mlc-itembox__title${item.promoted ? ' mlc-itembox__title--promoting' : ''}">${item.title}</h3>
            <span class="mlc-itembox__offer-type ${offerTypeClass}">${offerTypeLabel}</span>
            <div class="mlc-itembox__price"><span class="ml-offer-price">${item.pricePln} zł</span></div>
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
});

/**
 * @fileoverview Allegro Lokalnie marketplace adapter powering search, offer details,
 * seller listings, similar offers, autocomplete suggestions, and bounded image downloads.
 */

import crypto from 'node:crypto';
import { parse } from 'node-html-parser';
import type { AuthManager } from '../auth/manager.js';
import { resolveCategoryPath } from '../config/categories.js';
import { DEFAULT_DOMAIN, DEFAULT_PAGE_SIZE, type LokalnieDomain } from '../config/domains.js';
import { DEFAULT_MAX_IMAGE_BYTES, type LokalnieHttpClient } from '../http/client.js';
import { LokalnieAuthError, LokalnieError, LokalnieWafError } from '../http/errors.js';
import { parseListingPageHtml } from '../parsers/listing.parser.js';
import { parseOfferPageHtml } from '../parsers/offer.parser.js';
import type { ToolImageContent } from '../tools/response.js';
import type {
  RawAdditionalDataItem,
  RawCompanyInfoResponse,
  RawGraphqlCitiesResponse,
  RawGraphqlSearchResponse,
  RawSimilarCarouselParams,
  RawSimilarOfferItem,
  RawSimilarOffersResponse,
} from '../types/api.js';
import type {
  CategorySearchSuggestion,
  LocationSuggestion,
  NormalizedListingDetails,
  NormalizedListingSummary,
  NormalizedPrice,
  NormalizedSearchResult,
  OfferType,
  SearchListingsParams,
  TotalCountScope,
} from '../types/domain.js';
import {
  convertPriceExact,
  convertPriceFilter,
  filterListingsByConvertedPrice,
  safeConvertPrice,
} from '../utils/currency.js';
import {
  computeAuctionTiming,
  computePaginationSlice,
  foldDiacritics,
  formatPlnDisplay,
  groszeToPln,
  matchesTitleTokens,
  normalizeItemCondition,
  normalizeSellerHandle,
  parseListingIdOrUrl,
  toAllegroConditionParam,
} from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import { LruCache } from '../utils/lru-cache.js';

const MAX_IMAGES_HARD_CAP = 20;
const MAX_TOTAL_IMAGE_BYTES = DEFAULT_MAX_IMAGE_BYTES;
const MAX_SEARCH_PAGES_PER_CALL = 3;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Maximum items requested per sub-query in a single-pass multi-query search (`2 * DEFAULT_PAGE_SIZE`).
 */
export const MAX_MULTI_QUERY_SUB_FETCH = DEFAULT_PAGE_SIZE * 2;

const hasMoreUpstreamMap = new WeakMap<object, boolean>();

/**
 * Returns whether upstream reported additional pages beyond what `searchListings` fetched.
 */
export function getHasMoreUpstream(result: object): boolean | undefined {
  return hasMoreUpstreamMap.get(result);
}

const CITIES_SUGGESTIONS_QUERY = `
query citiesSuggestions($phrase: String!) {
  listingCitiesSuggestions(phrase: $phrase) {
    name
    slug
    state
    county
  }
}`.trim();

const SEARCH_SUGGESTIONS_QUERY = `
query searchSuggestions($phrase: String!) {
  listingSearchSuggestions(phrase: $phrase) {
    phrase
    category {
      id
      name
      urlPath
    }
  }
}`.trim();

const COMPANY_DETAILS_QUERY = `
query CompanyDetails($userId: BinaryId!) {
  userCompanyInfo(userId: $userId) {
    address
    city
    krs
    logoUrl
    name
    nip
    regon
    zipCode
  }
}`.trim();

function extractCsrfFromHtml(html: string): string | undefined {
  const metaMatch = html.match(
    /<meta\s+[^>]*name=["']csrf-token["'][^>]*content=["']([^"']+)["']/i
  );
  if (metaMatch?.[1]) {
    return metaMatch[1].trim();
  }
  const reversedMatch = html.match(
    /<meta\s+[^>]*content=["']([^"']+)["'][^>]*name=["']csrf-token["']/i
  );
  if (reversedMatch?.[1]) {
    return reversedMatch[1].trim();
  }
  const content = parse(html)
    .querySelector('meta[name="csrf-token"]')
    ?.getAttribute('content')
    ?.trim();
  return content || undefined;
}

function mapSortToQueryParam(sortBy: SearchListingsParams['sortBy']): string | undefined {
  switch (sortBy) {
    case 'newest':
      return 'startingTime-desc';
    case 'price_asc':
      return 'price-asc';
    case 'price_desc':
      return 'price-desc';
    case 'nearest':
      return 'distanceFrom-asc';
    case 'relevance':
    case 'ending_soon':
    default:
      return undefined;
  }
}

function mapOfferTypeToQueryParam(offerType: OfferType | undefined): string | undefined {
  switch (offerType) {
    case 'buy_now':
      return 'kup-teraz';
    case 'bidding':
      return 'licytacja';
    case 'classified':
      return 'ogloszenie';
    default:
      return undefined;
  }
}

/**
 * Primary Allegro Lokalnie marketplace adapter.
 */
export class LokalnieAdapter {
  private readonly httpClient: LokalnieHttpClient;
  private readonly defaultDomain: LokalnieDomain;
  private readonly authManager?: AuthManager;
  private readonly uuidToSlugCache = new LruCache<string, string>(500, 30 * 60_000);
  private readonly similarParamsCache = new LruCache<string, RawSimilarCarouselParams>(
    500,
    30 * 60_000
  );
  private readonly citySlugCache = new LruCache<string, string>(200, 60 * 60_000);
  private readonly suggestionCache = new LruCache<
    string,
    { locations: LocationSuggestion[]; categories: CategorySearchSuggestion[] }
  >(200, 10 * 60_000);
  private readonly anonCsrfCache = new Map<string, string>();

  constructor(options: {
    httpClient: LokalnieHttpClient;
    defaultDomain?: LokalnieDomain;
    authManager?: AuthManager;
  }) {
    this.httpClient = options.httpClient;
    this.defaultDomain = options.defaultDomain ?? DEFAULT_DOMAIN;
    this.authManager = options.authManager;
  }

  public getHttpClient(): LokalnieHttpClient {
    return this.httpClient;
  }

  public getAuthManager(): AuthManager | undefined {
    return this.authManager;
  }

  public getDefaultDomain(): LokalnieDomain {
    return this.defaultDomain;
  }

  private async getAnonCsrfCacheKey(domain: LokalnieDomain): Promise<string> {
    const authGen = this.authManager?.getSessionGeneration(domain) ?? 0;
    const uiKey = await this.httpClient.getCookieJar().getCookie(domain, '_ui_key');
    const cookieFingerprint = uiKey
      ? crypto.createHash('sha256').update(uiKey).digest('hex').slice(0, 16)
      : 'anon';
    return `${domain}:${authGen}:${cookieFingerprint}`;
  }

  private async captureCsrfFromHtml(domain: LokalnieDomain, html: string): Promise<void> {
    const token = extractCsrfFromHtml(html);
    if (!token) {
      return;
    }
    const cacheKey = await this.getAnonCsrfCacheKey(domain);
    const domainPrefix = `${domain}:`;
    for (const key of this.anonCsrfCache.keys()) {
      if (key.startsWith(domainPrefix)) {
        this.anonCsrfCache.delete(key);
      }
    }
    // Keep public SSR tokens strictly isolated from AuthManager's authenticated CSRF cache.
    this.anonCsrfCache.set(cacheKey, token);
  }

  private async ensurePublicCsrfToken(domain: LokalnieDomain): Promise<string | undefined> {
    const fromAuth = this.authManager?.getCachedCsrfToken(domain);
    if (fromAuth) {
      return fromAuth;
    }
    const cacheKey = await this.getAnonCsrfCacheKey(domain);
    const cached = this.anonCsrfCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const res = await this.httpClient.requestText({
      url: `https://${domain}/oferty`,
      domain,
    });
    await this.captureCsrfFromHtml(domain, res.body);
    return this.anonCsrfCache.get(await this.getAnonCsrfCacheKey(domain));
  }

  private async resolveCitySlug(
    rawCity: number | string | undefined,
    domain: LokalnieDomain
  ): Promise<string | undefined> {
    if (rawCity === undefined) {
      return undefined;
    }
    const trimmed = String(rawCity).trim();
    if (!trimmed) {
      return undefined;
    }
    const cacheKey = `${domain}:${trimmed.toLowerCase()}`;
    const cached = this.citySlugCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    // Looks like an already valid lowercase slug (e.g. "warszawa", "zielona-gora")
    if (/^[a-z0-9-]+$/.test(trimmed)) {
      this.citySlugCache.set(cacheKey, trimmed);
      return trimmed;
    }

    try {
      const suggestions = await this.suggestLocationsAndCategories(trimmed, domain, 'cities');
      const first = suggestions.locations[0];
      if (first?.slug) {
        this.citySlugCache.set(cacheKey, first.slug);
        return first.slug;
      }
    } catch (error) {
      if (error instanceof LokalnieWafError || error instanceof LokalnieAuthError) {
        throw error;
      }
    }

    const fallbackSlug = foldDiacritics(trimmed)
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (fallbackSlug) {
      this.citySlugCache.set(cacheKey, fallbackSlug);
      return fallbackSlug;
    }
    return undefined;
  }

  /**
   * Builds a clean Allegro Lokalnie SSR search URL for a given page number (`1`-based).
   */
  public buildSearchUrl(options: {
    domain: LokalnieDomain;
    query?: string;
    categoryPath?: string;
    citySlug?: string;
    page?: number;
    params: SearchListingsParams<LokalnieDomain>;
    minPln?: number;
    maxPln?: number;
  }): { url: string; searchParams: Record<string, string | number | boolean | undefined> } {
    const { domain, query, categoryPath, citySlug, page = 1, params, minPln, maxPln } = options;
    const cleanQuery = query?.trim();

    let pathname = '/oferty';
    if (categoryPath) {
      pathname = `/oferty/${categoryPath.replace(/^\/+|\/+$/g, '')}`;
    } else if (cleanQuery) {
      pathname = `/oferty/q/${encodeURIComponent(cleanQuery)}`;
    }

    const searchParams: Record<string, string | number | boolean | undefined> = {};
    if (categoryPath && cleanQuery) {
      searchParams.string = cleanQuery;
    }

    const source = params.source ?? 'lokalnie';
    if (source === 'lokalnie') {
      searchParams.zrodlo = 'lokalnie';
    } else if (source === 'allegro') {
      searchParams.zrodlo = 'allegro';
    }

    const typ = mapOfferTypeToQueryParam(params.offerType);
    if (typ) {
      searchParams.typ = typ;
    }

    const sortParam = mapSortToQueryParam(params.sortBy);
    if (sortParam) {
      searchParams.sort = sortParam;
    }

    if (params.condition) {
      searchParams.stan = toAllegroConditionParam(params.condition);
    }

    if (minPln !== undefined) {
      searchParams.cena_od = Number.isInteger(minPln) ? minPln : Number(minPln.toFixed(2));
    }
    if (maxPln !== undefined) {
      searchParams.cena_do = Number.isInteger(maxPln) ? maxPln : Number(maxPln.toFixed(2));
    }

    if (citySlug) {
      searchParams.miasto = citySlug;
      if (params.distanceKm !== undefined) {
        searchParams.odleglosc = Math.round(params.distanceKm);
      }
    }

    if (page > 1) {
      searchParams.page = page;
    }

    return {
      url: `https://${domain}${pathname}`,
      searchParams,
    };
  }

  /**
   * Executes a filtered, paginated search across Allegro Lokalnie `/oferty/*` SSR pages.
   */
  public async searchListings(
    params: SearchListingsParams<LokalnieDomain> = {}
  ): Promise<NormalizedSearchResult<LokalnieDomain>> {
    if (params.regionId !== undefined && String(params.regionId).trim() !== '') {
      throw new LokalnieError(
        'regionId filtering is not supported on Allegro Lokalnie; use cityId / location (city name or slug) with optional distanceKm instead.',
        'INVALID_PARAMETERS'
      );
    }

    const domain = params.domain ?? this.defaultDomain;
    const categoryPath = resolveCategoryPath(params.categoryId);
    const citySlug = await this.resolveCitySlug(params.cityId, domain);

    const priceConversion = convertPriceFilter(
      params.minPrice,
      params.maxPrice,
      params.currency,
      'PLN'
    );

    const limit = Math.min(MAX_MULTI_QUERY_SUB_FETCH, Math.max(1, params.limit ?? 20));
    const offset = Math.max(0, params.offset ?? 0);
    const needsExtraHeadroom = Boolean(
      params.excludePromoted ||
        params.sellerType ||
        params.deliveryOnly ||
        params.titleOnly ||
        params.sortBy === 'ending_soon' ||
        priceConversion?.isConverted
    );
    const fetchWindow = needsExtraHeadroom ? Math.max(limit * 2, DEFAULT_PAGE_SIZE) : limit;
    const { startPage, startIndexInPage, pagesToFetch } = computePaginationSlice(
      offset,
      fetchWindow,
      DEFAULT_PAGE_SIZE
    );
    const cappedPages = Math.min(MAX_SEARCH_PAGES_PER_CALL, Math.max(1, pagesToFetch));

    const collected: NormalizedListingSummary<LokalnieDomain>[] = [];
    const seenIds = new Set<string>();
    let rawCollectedCount = 0;
    let rawUpstreamTotalCount = 0;
    let hasMoreUpstream = false;
    let partial = false;
    let wafError: Record<string, unknown> | undefined;

    for (let i = 0; i < cappedPages; i++) {
      const pageNum = startPage + i;
      const { url, searchParams } = this.buildSearchUrl({
        domain,
        query: params.query,
        categoryPath,
        citySlug,
        page: pageNum,
        params,
        minPln: priceConversion?.effectiveMinPrice,
        maxPln: priceConversion?.effectiveMaxPrice,
      });

      let response: Awaited<ReturnType<LokalnieHttpClient['requestText']>>;
      try {
        response = await this.httpClient.requestText({
          url,
          domain,
          searchParams,
        });
      } catch (error) {
        if (error instanceof LokalnieWafError && i > 0 && collected.length > 0) {
          partial = true;
          wafError = error.toJSON();
          hasMoreUpstream = true;
          logger.warn(
            `WAF blocked search pagination on page ${pageNum}; preserving ${collected.length} collected listing(s).`
          );
          break;
        }
        throw error;
      }
      await this.captureCsrfFromHtml(domain, response.body);

      const parsed = parseListingPageHtml(response.body, domain);
      if (i === 0) {
        rawUpstreamTotalCount = parsed.totalCount;
      }

      const sliceStart = i === 0 ? startIndexInPage : 0;
      const pageSlice = parsed.listings.slice(sliceStart);
      rawCollectedCount += pageSlice.length;
      for (const item of pageSlice) {
        if (seenIds.has(item.id)) {
          continue;
        }
        seenIds.add(item.id);
        collected.push(item);
      }

      const hasNextPage = Boolean(parsed.navigation?.has_next_page) && parsed.listings.length > 0;
      hasMoreUpstream =
        parsed.navigation !== undefined
          ? hasNextPage
          : rawUpstreamTotalCount > offset + rawCollectedCount && parsed.listings.length > 0;
      if (!hasNextPage) {
        break;
      }
    }

    const hasExplicitPriceBounds =
      params.minPrice !== undefined ||
      params.maxPrice !== undefined ||
      priceConversion?.effectiveMinPrice !== undefined ||
      priceConversion?.effectiveMaxPrice !== undefined;

    const hasExplicitClientFilter = Boolean(
      params.excludePromoted ||
        params.sellerType ||
        params.deliveryOnly ||
        (params.titleOnly && params.query?.trim()) ||
        (priceConversion?.isConverted &&
          (priceConversion.originalMinPrice !== undefined ||
            priceConversion.originalMaxPrice !== undefined))
    );

    let filtered = collected;

    if (params.excludePromoted) {
      filtered = filtered.filter((item) => !item.isPromoted);
    }
    if (params.sellerType === 'private') {
      filtered = filtered.filter((item) => !item.isBusiness);
    } else if (params.sellerType === 'business') {
      filtered = filtered.filter((item) => item.isBusiness);
    }
    if (params.deliveryOnly) {
      filtered = filtered.filter((item) => item.deliveryAvailable);
    }
    if (params.titleOnly && params.query?.trim()) {
      filtered = filtered.filter((item) => matchesTitleTokens(item.title, params.query!));
    }

    // Enforce local PLN bounds strictly in case sponsored/promoted slots ignored query filters
    // and drop free/exchange (amount === null) listings whenever explicit price bounds are set
    const preLocalPriceCount = filtered.length;
    if (hasExplicitPriceBounds) {
      filtered = filtered.filter((item) => item.price.amount !== null);
    }
    if (priceConversion?.effectiveMinPrice !== undefined) {
      filtered = filtered.filter(
        (item) =>
          item.price.amount !== null && item.price.amount >= priceConversion.effectiveMinPrice!
      );
    }
    if (priceConversion?.effectiveMaxPrice !== undefined) {
      filtered = filtered.filter(
        (item) =>
          item.price.amount !== null && item.price.amount <= priceConversion.effectiveMaxPrice!
      );
    }
    let localPriceBoundsDropped = filtered.length < preLocalPriceCount;

    // Exact post-conversion currency bound check (drops Math.ceil overshoot items)
    if (priceConversion) {
      filtered = filterListingsByConvertedPrice(filtered, priceConversion);
    }

    if (params.sortBy === 'ending_soon') {
      filtered = [...filtered].sort((a, b) => {
        const endA = a.endingAt ? Date.parse(a.endingAt) : Number.POSITIVE_INFINITY;
        const endB = b.endingAt ? Date.parse(b.endingAt) : Number.POSITIVE_INFINITY;
        return (Number.isNaN(endA) ? Number.POSITIVE_INFINITY : endA) -
          (Number.isNaN(endB) ? Number.POSITIVE_INFINITY : endB);
      });
    }

    const sliced = filtered.slice(0, limit);
    let finalListings: Array<
      NormalizedListingSummary<LokalnieDomain> | NormalizedListingDetails<LokalnieDomain>
    > = sliced;
    let postEnrichmentDropped = 0;

    if (params.includeDetails && sliced.length > 0 && !partial) {
      const enriched: Array<
        NormalizedListingSummary<LokalnieDomain> | NormalizedListingDetails<LokalnieDomain>
      > = [];
      for (let i = 0; i < sliced.length; i++) {
        const summary = sliced[i]!;
        try {
          const detail = await this.getListingDetails(summary.url, domain);
          enriched.push(detail);
        } catch (error) {
          if (error instanceof LokalnieAuthError) {
            throw error;
          }
          if (error instanceof LokalnieWafError) {
            partial = true;
            wafError = error.toJSON();
            logger.warn(
              `WAF blocked detail enrichment at listing ${i + 1}/${sliced.length} (${summary.id}); preserving remaining summaries.`
            );
            enriched.push(...sliced.slice(i));
            break;
          }
          logger.warn(
            `Failed to enrich listing ${summary.id}: ${error instanceof Error ? error.message : String(error)}`
          );
          enriched.push(summary);
        }
      }
      finalListings = enriched;

      // Re-apply price bounds after enrichment if price shifted
      const prePostEnrichmentCount = finalListings.length;
      if (hasExplicitPriceBounds) {
        finalListings = finalListings.filter((item) => item.price.amount !== null);
      }
      if (priceConversion?.effectiveMinPrice !== undefined) {
        finalListings = finalListings.filter(
          (item) =>
            item.price.amount !== null && item.price.amount >= priceConversion.effectiveMinPrice!
        );
      }
      if (priceConversion?.effectiveMaxPrice !== undefined) {
        finalListings = finalListings.filter(
          (item) =>
            item.price.amount !== null && item.price.amount <= priceConversion.effectiveMaxPrice!
        );
      }
      if (priceConversion) {
        finalListings = filterListingsByConvertedPrice(finalListings, priceConversion);
      }
      postEnrichmentDropped = prePostEnrichmentCount - finalListings.length;
      if (postEnrichmentDropped > 0) {
        localPriceBoundsDropped = true;
      }
    }

    const normTargetCurrency = params.currency?.trim().toUpperCase();
    if (normTargetCurrency) {
      finalListings = finalListings.map((item) => {
        const isConverted = normTargetCurrency !== item.price.currency.toUpperCase();
        let convertedAmount: number | null;
        if (item.price.amount === null) {
          convertedAmount = null;
        } else if (!isConverted) {
          convertedAmount = item.price.amount;
        } else {
          try {
            convertedAmount = convertPriceExact(
              item.price.amount,
              item.price.currency,
              normTargetCurrency
            );
          } catch {
            convertedAmount = safeConvertPrice(
              item.price.amount,
              item.price.currency,
              normTargetCurrency
            );
          }
        }
        return {
          ...item,
          price: {
            ...item.price,
            convertedAmount,
            convertedCurrency: normTargetCurrency,
            targetCurrency: normTargetCurrency,
            isConverted,
          },
        };
      });
    }

    const clientSideFiltered = hasExplicitClientFilter || localPriceBoundsDropped;
    const upstreamTotalCount = Math.max(rawUpstreamTotalCount, collected.length);
    const resolvedTotalCount = clientSideFiltered
      ? Math.max(finalListings.length, filtered.length - postEnrichmentDropped)
      : Math.max(rawUpstreamTotalCount, finalListings.length);
    const totalCountScope: TotalCountScope | undefined = clientSideFiltered
      ? offset === 0 &&
        !hasMoreUpstream &&
        !(postEnrichmentDropped > 0 && filtered.length > sliced.length)
        ? 'filtered_exact'
        : 'filtered_window'
      : undefined;

    const result: NormalizedSearchResult<LokalnieDomain> = {
      platform: 'allegro_lokalnie',
      domain,
      ...(params.query ? { query: params.query } : {}),
      totalCount: resolvedTotalCount,
      ...(clientSideFiltered
        ? {
            upstreamTotalCount,
            totalCountScope,
          }
        : {}),
      returnedCount: finalListings.length,
      offset,
      limit,
      ...(categoryPath ? { resolvedCategoryId: categoryPath } : {}),
      ...(citySlug ? { resolvedCityId: citySlug } : {}),
      ...(priceConversion
        ? {
            priceFilter: priceConversion,
          }
        : {}),
      ...(partial ? { partial: true } : {}),
      ...(wafError ? { wafError } : {}),
      listings: finalListings,
    };
    hasMoreUpstreamMap.set(result, hasMoreUpstream);
    return result;
  }

  /**
   * Resolves a UUID via `POST /api/additionaldata/offers` -> `item_id` slug when needed,
   * and returns the canonical offer URL and slug.
   */
  public async resolveOfferUrl(
    listingIdOrUrl: string,
    domain: LokalnieDomain = this.defaultDomain
  ): Promise<{ url: string; slug?: string; uuid?: string; domain: LokalnieDomain }> {
    const parsed = parseListingIdOrUrl(listingIdOrUrl);
    const effectiveDomain = parsed.detectedDomain ?? domain;

    if (parsed.slug) {
      return {
        url: parsed.url ?? `https://${effectiveDomain}/oferta/${parsed.slug}`,
        slug: parsed.slug,
        uuid: parsed.uuid,
        domain: effectiveDomain,
      };
    }

    if (parsed.uuid) {
      const cachedSlug = this.uuidToSlugCache.get(`${effectiveDomain}:${parsed.uuid}`);
      if (cachedSlug) {
        return {
          url: `https://${effectiveDomain}/oferta/${cachedSlug}`,
          slug: cachedSlug,
          uuid: parsed.uuid,
          domain: effectiveDomain,
        };
      }

      const csrfToken = await this.ensurePublicCsrfToken(effectiveDomain);
      const res = await this.httpClient.requestJson<RawAdditionalDataItem[]>({
        url: `https://${effectiveDomain}/api/additionaldata/offers`,
        method: 'POST',
        domain: effectiveDomain,
        json: { offer_ids: [parsed.uuid] },
        headers: {
          ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
          Accept: 'application/json',
        },
      });

      const resolvedSlug = Array.isArray(res) ? res[0]?.item_id?.trim() : undefined;
      if (
        !resolvedSlug ||
        resolvedSlug.includes('/') ||
        resolvedSlug.includes('?') ||
        resolvedSlug.includes('#') ||
        resolvedSlug.includes('..')
      ) {
        throw new LokalnieError(
          `Could not resolve offer UUID "${parsed.uuid}" to an active listing slug on ${effectiveDomain}.`,
          'LISTING_NOT_FOUND'
        );
      }

      this.uuidToSlugCache.set(`${effectiveDomain}:${parsed.uuid}`, resolvedSlug);
      return {
        url: `https://${effectiveDomain}/oferta/${resolvedSlug}`,
        slug: resolvedSlug,
        uuid: parsed.uuid,
        domain: effectiveDomain,
      };
    }

    throw new LokalnieError(
      `Invalid listing identifier "${listingIdOrUrl}".`,
      'INVALID_PARAMETERS'
    );
  }

  /**
   * Retrieves full normalized offer details by UUID, slug, or full URL (zero-auth SSR).
   */
  public async getListingDetails(
    listingIdOrUrl: string,
    domain: LokalnieDomain = this.defaultDomain
  ): Promise<NormalizedListingDetails<LokalnieDomain>> {
    const { parsed } = await this.fetchAndParseOfferPage(listingIdOrUrl, domain);
    return parsed.details;
  }

  /**
   * Fetches and parses an offer page returning both normalized details and internal islands.
   */
  public async fetchAndParseOfferPage(
    listingIdOrUrl: string,
    domain: LokalnieDomain = this.defaultDomain
  ): Promise<{
    url: string;
    domain: LokalnieDomain;
    parsed: ReturnType<typeof parseOfferPageHtml<LokalnieDomain>>;
  }> {
    const resolved = await this.resolveOfferUrl(listingIdOrUrl, domain);
    const response = await this.httpClient.requestText({
      url: resolved.url,
      domain: resolved.domain,
    });
    await this.captureCsrfFromHtml(resolved.domain, response.body);

    const parsed = parseOfferPageHtml(response.body, response.url ?? resolved.url);
    if (parsed.details.id && parsed.details.slug) {
      this.uuidToSlugCache.set(`${resolved.domain}:${parsed.details.id}`, parsed.details.slug);
    }
    if (parsed.similarCarouselParams) {
      if (parsed.details.id) {
        this.similarParamsCache.set(
          `${resolved.domain}:${parsed.details.id}`,
          parsed.similarCarouselParams
        );
      }
      if (parsed.details.slug) {
        this.similarParamsCache.set(
          `${resolved.domain}:${parsed.details.slug}`,
          parsed.similarCarouselParams
        );
      }
    }

    return {
      url: resolved.url,
      domain: resolved.domain,
      parsed,
    };
  }

  /**
   * Retrieves active listings published by a seller (`/uzytkownik/<handle>`), safely handling
   * percent-encoded handles like `Client%3A119157391` without double-encoding.
   */
  public async getSellerListings(options: {
    userId: string | number;
    domain?: LokalnieDomain;
    limit?: number;
    offset?: number;
    includeCompanyInfo?: boolean;
  }): Promise<
    NormalizedSearchResult<LokalnieDomain> & {
      sellerCompanyInfo?: RawCompanyInfoResponse['data'] extends infer D
        ? D extends { userCompanyInfo?: infer C }
          ? C
          : never
        : never;
    }
  > {
    const domain = options.domain ?? this.defaultDomain;
    const rawUser = String(options.userId).trim();
    const handle = normalizeSellerHandle(rawUser);
    const encodedHandle = encodeURIComponent(handle);
    const limit = Math.min(50, Math.max(1, options.limit ?? 20));
    const offset = Math.max(0, options.offset ?? 0);

    const { startPage, startIndexInPage, pagesToFetch } = computePaginationSlice(
      offset,
      limit,
      DEFAULT_PAGE_SIZE
    );
    const cappedPages = Math.min(MAX_SEARCH_PAGES_PER_CALL, Math.max(1, pagesToFetch));

    const collected: NormalizedListingSummary<LokalnieDomain>[] = [];
    const seenIds = new Set<string>();
    let totalCount = 0;

    for (let i = 0; i < cappedPages; i++) {
      const pageNum = startPage + i;
      const response = await this.httpClient.requestText({
        url: `https://${domain}/uzytkownik/${encodedHandle}`,
        domain,
        searchParams: pageNum > 1 ? { page: pageNum } : undefined,
      });
      await this.captureCsrfFromHtml(domain, response.body);

      const parsed = parseListingPageHtml(response.body, domain);
      if (i === 0) {
        totalCount = parsed.totalCount;
      }

      const sliceStart = i === 0 ? startIndexInPage : 0;
      for (const item of parsed.listings.slice(sliceStart)) {
        if (seenIds.has(item.id)) {
          continue;
        }
        seenIds.add(item.id);
        collected.push(item);
      }

      if (!parsed.navigation?.has_next_page || parsed.listings.length === 0) {
        break;
      }
    }

    const listings = collected.slice(0, limit);
    let sellerCompanyInfo: NonNullable<RawCompanyInfoResponse['data']>['userCompanyInfo'];

    if (options.includeCompanyInfo) {
      try {
        let sellerUuid: string | undefined = UUID_REGEX.test(handle) ? handle : undefined;
        if (!sellerUuid && collected.length > 0) {
          const { parsed } = await this.fetchAndParseOfferPage(collected[0]!.url, domain);
          const candidateId = parsed.details.seller?.id?.trim();
          if (candidateId && UUID_REGEX.test(candidateId)) {
            sellerUuid = candidateId;
          }
        }

        if (!sellerUuid) {
          logger.warn(
            `Skipping CompanyDetails lookup for seller "${handle}": unable to resolve seller UUID.`
          );
        } else {
          const companyRes = await this.httpClient.requestJson<RawCompanyInfoResponse>({
            url: `https://${domain}/mobile_api`,
            method: 'POST',
            domain,
            json: {
              operationName: 'CompanyDetails',
              query: COMPANY_DETAILS_QUERY,
              variables: { userId: sellerUuid },
            },
          });
          if (Array.isArray(companyRes?.errors) && companyRes.errors.length > 0) {
            logger.warn(
              `CompanyDetails GraphQL errors for seller "${sellerUuid}": ${companyRes.errors.map((e) => e.message).join('; ')}`
            );
          } else if (companyRes?.data?.userCompanyInfo) {
            sellerCompanyInfo = companyRes.data.userCompanyInfo;
          }
        }
      } catch (error) {
        if (error instanceof LokalnieWafError || error instanceof LokalnieAuthError) {
          throw error;
        }
        logger.warn(
          `Failed to retrieve CompanyDetails for seller "${handle}": ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    return {
      platform: 'allegro_lokalnie',
      domain,
      totalCount: Math.max(totalCount, listings.length),
      returnedCount: listings.length,
      offset,
      limit,
      listings,
      ...(sellerCompanyInfo ? { sellerCompanyInfo } : {}),
    };
  }

  /**
   * Retrieves similar offers via `GET /api/similar_offers`, resolving required
   * `{ offer_id, category_id, category_tree }` from cache or `/oferta/<slug>` HTML.
   */
  public async getSimilarListings(options: {
    listingId: string;
    domain?: LokalnieDomain;
    limit?: number;
  }): Promise<NormalizedListingSummary<LokalnieDomain>[]> {
    const domain = options.domain ?? this.defaultDomain;
    const limit = Math.min(30, Math.max(1, options.limit ?? 15));
    const ident = parseListingIdOrUrl(options.listingId);
    const effectiveDomain = ident.detectedDomain ?? domain;

    let params: RawSimilarCarouselParams | undefined =
      (ident.uuid && this.similarParamsCache.get(`${effectiveDomain}:${ident.uuid}`)) ||
      (ident.slug && this.similarParamsCache.get(`${effectiveDomain}:${ident.slug}`)) ||
      undefined;

    if (!params) {
      const { parsed } = await this.fetchAndParseOfferPage(options.listingId, effectiveDomain);
      params = parsed.similarCarouselParams;
    }

    if (!params) {
      return [];
    }

    const res = await this.httpClient.requestJson<RawSimilarOffersResponse>({
      url: `https://${effectiveDomain}/api/similar_offers`,
      domain: effectiveDomain,
      searchParams: {
        offer_id: params.offer_id,
        category_id: params.category_id,
        category_tree: params.category_tree,
      },
    });

    const items = Array.isArray(res?.offers) ? res.offers : [];
    return items
      .slice(0, limit)
      .map((item) => this.normalizeSimilarOffer(item, effectiveDomain));
  }

  private normalizeSimilarOffer(
    item: RawSimilarOfferItem,
    domain: LokalnieDomain
  ): NormalizedListingSummary<LokalnieDomain> {
    const amountPln = groszeToPln(item.price_cents);
    const previousAmount =
      item.prices?.initial_price_cents !== undefined &&
      item.prices.initial_price_cents !== item.price_cents
        ? groszeToPln(item.prices.initial_price_cents)
        : undefined;

    const price: NormalizedPrice = {
      amount: amountPln,
      ...(previousAmount !== undefined ? { previousAmount } : {}),
      currency: 'PLN',
      display: formatPlnDisplay(amountPln),
      negotiable: Boolean(item.price_negotiable),
      free: amountPln === 0 && item.type !== 'bidding',
      exchange: false,
    };

    const offerType: OfferType | undefined =
      item.type === 'bidding' || item.type === 'buy_now' || item.type === 'classified'
        ? item.type
        : undefined;
    const condition = normalizeItemCondition(item.condition);
    const endingAt = item.ending_at ?? undefined;
    const endingInSeconds = endingAt
      ? computeAuctionTiming(endingAt).remainingSeconds
      : undefined;

    let sellerProfileUrl: string | undefined;
    if (item.seller_name) {
      try {
        sellerProfileUrl = `https://${domain}/uzytkownik/${encodeURIComponent(
          normalizeSellerHandle(item.seller_name)
        )}`;
      } catch {
        // Fallback when upstream seller display name contains non-handle chars
      }
    }

    const resolvedOfferUrl = item.offer_url
      ? new URL(item.offer_url, `https://${domain}`).toString()
      : `https://${domain}/oferta/${item.slug}`;

    return {
      platform: 'allegro_lokalnie',
      id: item.id,
      slug: item.slug,
      title: item.title,
      url: resolvedOfferUrl,
      domain,
      price,
      location: {
        ...(item.city ? { city: item.city } : {}),
        fullLocation: item.city ?? '',
      },
      createdAt: item.analytics?.created_at ?? '',
      ...(item.photo_url ? { thumbnailUrl: item.photo_url } : {}),
      photosCount: item.photo_url ? 1 : 0,
      isPromoted: false,
      isBusiness: false,
      deliveryAvailable: Boolean(item.smart || offerType !== 'classified'),
      ...(item.smart ? { smartEligible: true } : {}),
      ...(condition ? { condition } : {}),
      ...(item.seller_name
        ? {
            seller: {
              id: item.analytics?.seller_id ?? item.seller_name,
              name: item.seller_name,
              isBusiness: false,
              ...(sellerProfileUrl ? { profileUrl: sellerProfileUrl } : {}),
            },
          }
        : {}),
      ...(offerType ? { offerType } : {}),
      ...(typeof item.bidders_count === 'number' ? { biddersCount: item.bidders_count } : {}),
      ...(endingAt ? { endingAt } : {}),
      ...(endingInSeconds !== undefined ? { endingInSeconds } : {}),
    };
  }

  /**
   * Queries public GraphQL `/mobile_api` (`citiesSuggestions` & `searchSuggestions`)
   * with short-lived LRU caching.
   */
  public async suggestLocationsAndCategories(
    phrase: string,
    domain: LokalnieDomain = this.defaultDomain,
    type: 'both' | 'cities' | 'categories' = 'both'
  ): Promise<{
    locations: LocationSuggestion[];
    categories: CategorySearchSuggestion[];
  }> {
    const trimmed = phrase.trim();
    if (!trimmed) {
      throw new LokalnieError('Suggestion phrase cannot be empty.', 'INVALID_PARAMETERS');
    }

    const cacheKey = `${domain}:${type}:${trimmed.toLowerCase()}`;
    const cached = this.suggestionCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    let locations: LocationSuggestion[] = [];
    let categories: CategorySearchSuggestion[] = [];

    if (type === 'both' || type === 'cities') {
      const res = await this.httpClient.requestJson<RawGraphqlCitiesResponse>({
        url: `https://${domain}/mobile_api`,
        method: 'POST',
        domain,
        json: {
          operationName: 'citiesSuggestions',
          query: CITIES_SUGGESTIONS_QUERY,
          variables: { phrase: trimmed },
        },
      });
      if (Array.isArray(res?.errors) && res.errors.length > 0) {
        throw new LokalnieError(
          `GraphQL citiesSuggestions failed: ${res.errors.map((e) => e.message).join('; ')}`,
          'UPSTREAM_API_ERROR'
        );
      }
      locations = res?.data?.listingCitiesSuggestions ?? [];
    }

    if (type === 'both' || type === 'categories') {
      const res = await this.httpClient.requestJson<RawGraphqlSearchResponse>({
        url: `https://${domain}/mobile_api`,
        method: 'POST',
        domain,
        json: {
          operationName: 'searchSuggestions',
          query: SEARCH_SUGGESTIONS_QUERY,
          variables: { phrase: trimmed },
        },
      });
      if (Array.isArray(res?.errors) && res.errors.length > 0) {
        throw new LokalnieError(
          `GraphQL searchSuggestions failed: ${res.errors.map((e) => e.message).join('; ')}`,
          'UPSTREAM_API_ERROR'
        );
      }
      categories = res?.data?.listingSearchSuggestions ?? [];
    }

    for (const loc of locations) {
      if (loc.slug && loc.name) {
        this.citySlugCache.set(`${domain}:${loc.name.toLowerCase()}`, loc.slug);
      }
    }

    const result = { locations, categories };
    this.suggestionCache.set(cacheKey, result);
    return result;
  }

  /**
   * Downloads bounded listing photos sequentially and returns MCP base64 image blocks
   * capped at `<= 20` images and `<= 5 MiB` total decoded bytes.
   */
  public async fetchListingImageBlocks(
    listings: Array<{
      id: string;
      photos?: string[];
      thumbnailUrl?: string;
    }>,
    options: { maxImagesPerListing?: number; maxTotalImages?: number } = {}
  ): Promise<ToolImageContent[]> {
    const maxPerListing = Math.min(MAX_IMAGES_HARD_CAP, Math.max(1, options.maxImagesPerListing ?? 2));
    const maxTotal = Math.min(MAX_IMAGES_HARD_CAP, Math.max(1, options.maxTotalImages ?? MAX_IMAGES_HARD_CAP));
    const blocks: ToolImageContent[] = [];
    let totalBytes = 0;

    for (const listing of listings) {
      if (blocks.length >= maxTotal) {
        break;
      }
      const urls =
        listing.photos && listing.photos.length > 0
          ? listing.photos
          : listing.thumbnailUrl
            ? [listing.thumbnailUrl]
            : [];

      let attachedForListing = 0;
      for (const imgUrl of urls) {
        if (attachedForListing >= maxPerListing || blocks.length >= maxTotal) {
          break;
        }
        try {
          const downloaded = await this.httpClient.fetchImageAsBase64(imgUrl);
          if (totalBytes + downloaded.byteLength > MAX_TOTAL_IMAGE_BYTES) {
            logger.warn(
              `Skipping further listing images for ${listing.id}: cumulative response cap (5 MiB) reached.`
            );
            return blocks;
          }
          totalBytes += downloaded.byteLength;
          blocks.push({
            type: 'image',
            data: downloaded.base64,
            mimeType: downloaded.mimeType,
          });
          attachedForListing += 1;
        } catch (error) {
          if (error instanceof LokalnieWafError) {
            throw error;
          }
          logger.debug(
            `Skipped image download for ${listing.id}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    }

    return blocks;
  }
}

export { safeConvertPrice };

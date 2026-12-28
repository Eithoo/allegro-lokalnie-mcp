/**
 * @fileoverview MCP tool registrations for public zero-auth Allegro Lokalnie
 * search, browse, seller profile, similar offers, and autocomplete discovery.
 *
 * Exposes in `basic` mode (with 2 auction tools = 4 total):
 * - `search_listings_basic`
 * - `get_listing_details`
 *
 * Additional tools in `full` mode:
 * - `search_listings`
 * - `get_seller_listings`
 * - `get_similar_listings`
 * - `suggest_locations_and_categories`
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  getHasMoreUpstream,
  type LokalnieAdapter,
  MAX_MULTI_QUERY_SUB_FETCH,
} from '../adapters/lokalnie.js';
import { DEFAULT_DOMAIN, DEFAULT_PAGE_SIZE, type LokalnieDomain, resolveSingleDomain } from '../config/domains.js';
import type { LokalnieToolMode } from '../config/tool-mode.js';
import { LokalnieAuthError, LokalnieWafError } from '../http/errors.js';
import {
  type BasicSearchResult,
  type BatchQueryBreakdown,
  type ConvertedPriceFilter,
  ITEM_CONDITIONS,
  type NormalizedListingDetails,
  type NormalizedListingSummary,
  type NormalizedPrice,
  type NormalizedSearchResult,
  OFFER_SOURCES,
  OFFER_TYPES,
  SELLER_TYPES,
  type SearchListingsParams,
  SORT_OPTIONS,
  type TotalCountScope,
} from '../types/domain.js';
import {
  convertPriceExact,
  convertPriceFilter,
  filterListingsByConvertedPrice,
  safeConvertPrice,
} from '../utils/currency.js';
import {
  extractDomainFromUrl,
  filterListingKeywords,
  sortListingItems,
} from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import {
  executeToolHandler,
  normalizeToolPrefix,
  type RegisterToolsOptions,
  withExtraContent,
} from './response.js';

export const DEFAULT_MULTI_QUERY_DELAY_MS = 150;

export function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolves a list of distinct query strings from optional `query` and `queries` parameters.
 */
export function resolveSearchQueries(query?: string, queries?: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  const add = (q?: string) => {
    if (typeof q === 'string') {
      const trimmed = q.trim();
      if (trimmed.length > 0 && !seen.has(trimmed.toLowerCase())) {
        seen.add(trimmed.toLowerCase());
        result.push(trimmed);
      }
    }
  };

  if (query) {
    add(query);
  }
  if (queries && Array.isArray(queries)) {
    for (const q of queries) {
      add(q);
    }
  }

  return result;
}

export function getListingCompositeKey(
  listing: { id: string | number; domain?: string },
  fallbackDomain: string
): string {
  const domain = listing.domain ?? fallbackDomain;
  return `${domain}:${listing.id}`;
}

export function deduplicateListings<T extends { id: string | number; domain?: string }>(
  listings: T[],
  fallbackDomain: string
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];

  for (const listing of listings) {
    const key = getListingCompositeKey(listing, fallbackDomain);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(listing);
    }
  }

  return result;
}

export interface RegisterSearchToolsOptions extends RegisterToolsOptions {
  mode?: LokalnieToolMode;
}

/**
 * Projects a full `NormalizedSearchResult` into a token-efficient `BasicSearchResult`.
 */
export function toBasicSearchResult<TDomain extends string = LokalnieDomain>(
  result: NormalizedSearchResult<TDomain>
): BasicSearchResult<TDomain> {
  return {
    platform: 'allegro_lokalnie',
    domain: result.domain,
    ...(result.query !== undefined ? { query: result.query } : {}),
    totalCount: result.totalCount,
    ...(result.upstreamTotalCount !== undefined
      ? { upstreamTotalCount: result.upstreamTotalCount }
      : {}),
    ...(result.totalCountScope !== undefined ? { totalCountScope: result.totalCountScope } : {}),
    returnedCount: result.returnedCount,
    ...(result.partial !== undefined ? { partial: result.partial } : {}),
    ...(result.completedQueries !== undefined ? { completedQueries: result.completedQueries } : {}),
    ...(result.failedQuery !== undefined ? { failedQuery: result.failedQuery } : {}),
    ...(result.skippedQueries !== undefined ? { skippedQueries: result.skippedQueries } : {}),
    ...(result.wafError !== undefined ? { wafError: result.wafError } : {}),
    ...(result.queryBreakdown !== undefined ? { queryBreakdown: result.queryBreakdown } : {}),
    listings: result.listings.map((item) => ({
      platform: 'allegro_lokalnie',
      domain: item.domain ?? result.domain,
      id: item.id,
      title: item.title,
      price: item.price.display,
      amount: item.price.amount,
      currency: item.price.currency,
      ...(item.price.convertedAmount !== undefined
        ? { convertedAmount: item.price.convertedAmount }
        : {}),
      ...(item.price.targetCurrency !== undefined
        ? { targetCurrency: item.price.targetCurrency }
        : {}),
      ...(item.price.isConverted !== undefined
        ? { isConverted: item.price.isConverted }
        : {}),
      location: item.location.fullLocation,
      createdAt: item.createdAt,
      url: item.url,
      ...(item.offerType ? { offerType: item.offerType } : {}),
      ...(item.biddersCount !== undefined ? { biddersCount: item.biddersCount } : {}),
      ...(item.endingAt ? { endingAt: item.endingAt } : {}),
      ...(item.endingInSeconds !== undefined ? { endingInSeconds: item.endingInSeconds } : {}),
    })),
  };
}

/**
 * Attaches exact converted currency fields when a target currency is specified.
 */
export function applyCurrencyNormalizationToListings<T extends { price: NormalizedPrice }>(
  listings: T[],
  targetCurrency?: string
): T[] {
  if (!targetCurrency?.trim()) {
    return listings;
  }
  const normTarget = targetCurrency.trim().toUpperCase();

  return listings.map((listing) => {
    const nativeCurrency = listing.price.currency?.trim().toUpperCase() || normTarget;
    const isConverted = normTarget !== nativeCurrency;

    let convertedAmount: number | null | undefined =
      listing.price.convertedCurrency === normTarget ? listing.price.convertedAmount : undefined;
    if (convertedAmount === undefined) {
      if (listing.price.amount === null) {
        convertedAmount = null;
      } else if (listing.price.amount === 0) {
        convertedAmount = 0;
      } else if (!isConverted) {
        convertedAmount = listing.price.amount;
      } else {
        try {
          convertedAmount = convertPriceExact(listing.price.amount, nativeCurrency, normTarget);
        } catch {
          convertedAmount = safeConvertPrice(listing.price.amount, nativeCurrency, normTarget);
        }
      }
    }

    return {
      ...listing,
      price: {
        ...listing.price,
        convertedAmount,
        convertedCurrency: normTarget,
        targetCurrency: normTarget,
        isConverted,
      },
    };
  });
}

type SearchListingEntry =
  | NormalizedListingSummary<LokalnieDomain>
  | NormalizedListingDetails<LokalnieDomain>;

interface CompletedSubQuery {
  queryIndex: number;
  query: string;
  result: NormalizedSearchResult<LokalnieDomain>;
  matchedItems: SearchListingEntry[];
  cappedItems: SearchListingEntry[];
}

function applyPostEnrichmentPriceBounds<
  T extends { price: { amount: number | null; currency: string } },
>(
  listings: T[],
  baseParams: Pick<SearchListingsParams<LokalnieDomain>, 'minPrice' | 'maxPrice' | 'currency'>,
  priceFilter: ConvertedPriceFilter | undefined
): T[] {
  const effectivePriceFilter =
    priceFilter ??
    convertPriceFilter(baseParams.minPrice, baseParams.maxPrice, baseParams.currency, 'PLN');

  const hasExplicitPriceBounds =
    baseParams.minPrice !== undefined ||
    baseParams.maxPrice !== undefined ||
    effectivePriceFilter?.effectiveMinPrice !== undefined ||
    effectivePriceFilter?.effectiveMaxPrice !== undefined;

  let result = listings;
  if (hasExplicitPriceBounds) {
    result = result.filter((item) => item.price.amount !== null);
  }
  if (effectivePriceFilter?.effectiveMinPrice !== undefined) {
    result = result.filter(
      (item) =>
        item.price.amount !== null && item.price.amount >= effectivePriceFilter.effectiveMinPrice!
    );
  }
  if (effectivePriceFilter?.effectiveMaxPrice !== undefined) {
    result = result.filter(
      (item) =>
        item.price.amount !== null && item.price.amount <= effectivePriceFilter.effectiveMaxPrice!
    );
  }
  if (effectivePriceFilter) {
    result = filterListingsByConvertedPrice(result, effectivePriceFilter);
  }
  return result;
}

async function enrichCandidatesSequentially(
  adapter: LokalnieAdapter,
  candidates: SearchListingEntry[],
  resolvedDomain: LokalnieDomain
): Promise<{
  enriched: SearchListingEntry[];
  partial: boolean;
  wafError?: Record<string, unknown>;
}> {
  const enriched: SearchListingEntry[] = [];
  let partial = false;
  let wafError: Record<string, unknown> | undefined;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    try {
      const detail = await adapter.getListingDetails(candidate.url, resolvedDomain);
      enriched.push(detail);
    } catch (error) {
      if (error instanceof LokalnieAuthError) {
        throw error;
      }
      if (error instanceof LokalnieWafError) {
        partial = true;
        wafError = error.toJSON();
        logger.warn(
          `WAF blocked detail enrichment at listing ${i + 1}/${candidates.length} (${candidate.id}); preserving remaining summaries.`
        );
        enriched.push(...candidates.slice(i));
        break;
      }
      logger.warn(
        `Failed to enrich listing ${candidate.id}: ${error instanceof Error ? error.message : String(error)}`
      );
      enriched.push(candidate);
    }
  }

  return { enriched, partial, wafError };
}

async function executeSearchPipeline(
  adapter: LokalnieAdapter,
  options: {
    resolvedDomain: LokalnieDomain;
    searchQueries: string[];
    baseParams: Omit<SearchListingsParams<LokalnieDomain>, 'query' | 'limit'>;
    limit: number;
    perQueryLimit?: number;
    offset: number;
    sortBy: SearchListingsParams['sortBy'];
    currency?: string;
    excludeTerms?: string[];
    requireAllTerms?: string[];
  }
): Promise<NormalizedSearchResult<LokalnieDomain>> {
  const {
    resolvedDomain,
    searchQueries,
    baseParams,
    limit,
    perQueryLimit,
    offset,
    sortBy,
    currency,
    excludeTerms,
    requireAllTerms,
  } = options;

  const hasKeywordFilters = Boolean(
    excludeTerms?.some((t) => t.trim().length > 0) ||
      requireAllTerms?.some((t) => t.trim().length > 0)
  );
  const needsPreEnrichmentFilter = Boolean(baseParams.includeDetails && hasKeywordFilters);
  const phase1Params: Omit<SearchListingsParams<LokalnieDomain>, 'query' | 'limit'> =
    needsPreEnrichmentFilter ? { ...baseParams, includeDetails: false } : baseParams;

  // 1 SSR page holds 60 items, so fetch up to 60 items when post-filtering by keywords.
  const fetchLimit = hasKeywordFilters
    ? Math.min(DEFAULT_PAGE_SIZE, Math.max(limit * 2, 20))
    : limit;

  if (searchQueries.length <= 1) {
    const single = await adapter.searchListings({
      ...phase1Params,
      query: searchQueries[0] ?? undefined,
      domain: resolvedDomain,
      offset,
      sortBy,
      limit: fetchLimit,
    });
    const titleFiltered = filterListingKeywords(single.listings, {
      excludeTerms,
      requireAllTerms,
    });

    if (!hasKeywordFilters) {
      const normalized = applyCurrencyNormalizationToListings(titleFiltered, currency);
      const sliced = normalized.slice(0, limit);
      return {
        ...single,
        listings: sliced,
        returnedCount: sliced.length,
        limit,
      };
    }

    const effectiveFetchLimit = Math.min(fetchLimit, single.limit || fetchLimit);
    const hasMore = getHasMoreUpstream(single);
    const isWindowExhausted =
      hasMore === false ||
      (hasMore === undefined &&
        single.totalCount <= effectiveFetchLimit &&
        single.listings.length <= effectiveFetchLimit);

    if (!needsPreEnrichmentFilter) {
      const filtered = applyCurrencyNormalizationToListings(titleFiltered, currency);
      const sliced = filtered.slice(0, limit);
      const totalCountScope: TotalCountScope =
        !single.partial &&
        ((single.totalCountScope === 'filtered_exact' &&
          single.listings.length >= single.totalCount) ||
          (single.totalCountScope === undefined &&
            offset === 0 &&
            single.totalCount <= effectiveFetchLimit &&
            single.listings.length <= effectiveFetchLimit &&
            isWindowExhausted))
          ? 'filtered_exact'
          : 'filtered_window';

      return {
        ...single,
        upstreamTotalCount: single.upstreamTotalCount ?? single.totalCount,
        totalCount: filtered.length,
        totalCountScope,
        listings: sliced,
        returnedCount: sliced.length,
        limit,
      };
    }

    // Two-phase enrichment: cap title-filtered candidates before detail fetches, then re-filter descriptions.
    const candidates = titleFiltered.slice(0, limit);
    let partial = Boolean(single.partial);
    let wafError = single.wafError;
    let enriched: SearchListingEntry[] = candidates;

    if (!partial && candidates.length > 0) {
      const phase2 = await enrichCandidatesSequentially(adapter, candidates, resolvedDomain);
      enriched = phase2.enriched;
      if (phase2.partial) {
        partial = true;
        wafError = phase2.wafError;
      }
    }

    let postFiltered = filterListingKeywords(enriched, {
      excludeTerms,
      requireAllTerms,
    });
    postFiltered = applyPostEnrichmentPriceBounds(postFiltered, baseParams, single.priceFilter);
    postFiltered = applyCurrencyNormalizationToListings(postFiltered, currency);

    const postEnrichmentDropped = enriched.length - postFiltered.length;
    const totalCount = Math.max(postFiltered.length, titleFiltered.length - postEnrichmentDropped);
    const totalCountScope: TotalCountScope =
      !partial &&
      titleFiltered.length <= candidates.length &&
      postEnrichmentDropped === 0 &&
      ((single.totalCountScope === 'filtered_exact' &&
        single.listings.length >= single.totalCount) ||
        (single.totalCountScope === undefined &&
          offset === 0 &&
          single.totalCount <= effectiveFetchLimit &&
          single.listings.length <= effectiveFetchLimit &&
          isWindowExhausted))
        ? 'filtered_exact'
        : 'filtered_window';

    return {
      ...single,
      upstreamTotalCount: single.upstreamTotalCount ?? single.totalCount,
      totalCount,
      totalCountScope,
      ...(partial ? { partial: true } : {}),
      ...(wafError ? { wafError } : {}),
      listings: postFiltered,
      returnedCount: postFiltered.length,
      limit,
    };
  }

  let subQueryFetchLimit: number;
  if (offset > 0) {
    if (perQueryLimit !== undefined && !hasKeywordFilters) {
      subQueryFetchLimit = !baseParams.includeDetails
        ? Math.min(MAX_MULTI_QUERY_SUB_FETCH, Math.max(offset + limit, perQueryLimit))
        : Math.min(MAX_MULTI_QUERY_SUB_FETCH, offset + limit, perQueryLimit);
    } else if (perQueryLimit !== undefined && hasKeywordFilters) {
      subQueryFetchLimit = Math.min(
        MAX_MULTI_QUERY_SUB_FETCH,
        Math.max((offset + limit) * 2, perQueryLimit * 2, 20)
      );
    } else {
      subQueryFetchLimit = Math.min(
        MAX_MULTI_QUERY_SUB_FETCH,
        hasKeywordFilters ? Math.max((offset + limit) * 2, 20) : offset + limit
      );
    }
  } else {
    subQueryFetchLimit =
      baseParams.includeDetails && perQueryLimit !== undefined && !hasKeywordFilters
        ? Math.min(fetchLimit, perQueryLimit)
        : fetchLimit;
  }

  const completedEntries: CompletedSubQuery[] = [];
  const breakdownByIndex = new Map<number, BatchQueryBreakdown>();
  let partial = false;
  let failedQuery: string | undefined;
  let skippedQueries: string[] | undefined;
  let wafError: Record<string, unknown> | undefined;

  for (let i = 0; i < searchQueries.length; i++) {
    const currentQuery = searchQueries[i]!;
    if (i > 0 && DEFAULT_MULTI_QUERY_DELAY_MS > 0) {
      await delay(DEFAULT_MULTI_QUERY_DELAY_MS);
    }

    try {
      const subResult = await adapter.searchListings({
        ...phase1Params,
        query: currentQuery,
        domain: resolvedDomain,
        offset: 0,
        sortBy,
        limit: subQueryFetchLimit,
      });

      const keywordFiltered = filterListingKeywords(subResult.listings, {
        excludeTerms,
        requireAllTerms,
      });
      const normalized = applyCurrencyNormalizationToListings(keywordFiltered, currency);
      const bucketSorted =
        perQueryLimit !== undefined
          ? sortListingItems(normalized, sortBy, currency)
          : normalized;
      const cappedItems =
        perQueryLimit !== undefined ? bucketSorted.slice(0, perQueryLimit) : bucketSorted;

      completedEntries.push({
        queryIndex: i,
        query: currentQuery,
        result: subResult,
        matchedItems: normalized,
        cappedItems,
      });

      breakdownByIndex.set(i, {
        query: currentQuery,
        status: 'ok',
        upstreamTotalCount: subResult.upstreamTotalCount ?? subResult.totalCount,
        matchedCount:
          !hasKeywordFilters && subResult.totalCountScope !== undefined
            ? subResult.totalCount
            : normalized.length,
        returnedCount: 0,
      });

      if (subResult.partial) {
        partial = true;
        if (subResult.wafError) {
          wafError = subResult.wafError;
        }
        const remaining = searchQueries.slice(i + 1);
        skippedQueries = remaining;
        for (let j = i + 1; j < searchQueries.length; j++) {
          breakdownByIndex.set(j, {
            query: searchQueries[j]!,
            status: 'skipped',
            matchedCount: 0,
            returnedCount: 0,
          });
        }
        break;
      }
    } catch (error) {
      if (error instanceof LokalnieWafError) {
        if (completedEntries.length === 0) {
          throw error;
        }
        partial = true;
        failedQuery = currentQuery;
        skippedQueries = searchQueries.slice(i + 1);
        wafError = error.toJSON();
        breakdownByIndex.set(i, {
          query: currentQuery,
          status: 'waf_blocked',
          matchedCount: 0,
          returnedCount: 0,
        });
        for (let j = i + 1; j < searchQueries.length; j++) {
          breakdownByIndex.set(j, {
            query: searchQueries[j]!,
            status: 'skipped',
            matchedCount: 0,
            returnedCount: 0,
          });
        }
        break;
      }
      throw error;
    }
  }

  // Round-robin interleave across completed sub-query buckets before deduplication
  // so relevance/nearest preserve balanced coverage across all queries.
  const interleaved: Array<{ queryIndex: number; listing: SearchListingEntry }> = [];
  let maxBucketLen = 0;
  for (const entry of completedEntries) {
    if (entry.cappedItems.length > maxBucketLen) {
      maxBucketLen = entry.cappedItems.length;
    }
  }
  for (let rank = 0; rank < maxBucketLen; rank++) {
    for (const entry of completedEntries) {
      const listing = entry.cappedItems[rank];
      if (listing !== undefined) {
        interleaved.push({ queryIndex: entry.queryIndex, listing });
      }
    }
  }

  const seenKeys = new Set<string>();
  const listingOriginQueryIndex = new Map<string, number>();
  const deduplicated: SearchListingEntry[] = [];

  for (const candidate of interleaved) {
    const key = getListingCompositeKey(candidate.listing, resolvedDomain);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      listingOriginQueryIndex.set(key, candidate.queryIndex);
      deduplicated.push(candidate.listing);
    }
  }

  const sorted = sortListingItems(deduplicated, sortBy, currency);
  const candidates = sorted.slice(offset, offset + limit);

  let finalListings: SearchListingEntry[] = candidates;
  let postEnrichmentDropped = 0;

  if (needsPreEnrichmentFilter && !partial && candidates.length > 0) {
    const phase2 = await enrichCandidatesSequentially(adapter, candidates, resolvedDomain);
    if (phase2.partial) {
      partial = true;
      wafError = phase2.wafError;
    }
    const existingPriceFilter = completedEntries.find(
      (e) => e.result.priceFilter !== undefined
    )?.result.priceFilter;
    let postFiltered = filterListingKeywords(phase2.enriched, {
      excludeTerms,
      requireAllTerms,
    });
    postFiltered = applyPostEnrichmentPriceBounds(postFiltered, baseParams, existingPriceFilter);
    postFiltered = applyCurrencyNormalizationToListings(postFiltered, currency);
    postEnrichmentDropped = phase2.enriched.length - postFiltered.length;
    finalListings = postFiltered;
  }

  for (const item of finalListings) {
    const key = getListingCompositeKey(item, resolvedDomain);
    const originIdx = listingOriginQueryIndex.get(key);
    if (originIdx !== undefined) {
      const entry = breakdownByIndex.get(originIdx);
      if (entry) {
        entry.returnedCount += 1;
      }
    }
  }

  if (postEnrichmentDropped > 0) {
    const keptKeys = new Set(
      finalListings.map((item) => getListingCompositeKey(item, resolvedDomain))
    );
    for (const candidate of candidates) {
      const key = getListingCompositeKey(candidate, resolvedDomain);
      if (!keptKeys.has(key)) {
        const originIdx = listingOriginQueryIndex.get(key);
        if (originIdx !== undefined) {
          const entry = breakdownByIndex.get(originIdx);
          if (entry) {
            entry.matchedCount = Math.max(entry.returnedCount, entry.matchedCount - 1);
          }
        }
      }
    }
  }

  const queryBreakdown: BatchQueryBreakdown[] = searchQueries.map(
    (q, idx) =>
      breakdownByIndex.get(idx) ?? {
        query: q,
        status: 'skipped',
        matchedCount: 0,
        returnedCount: 0,
      }
  );

  const rawAllMatchedDeduplicatedCount =
    perQueryLimit !== undefined
      ? deduplicateListings(
          completedEntries.flatMap((e) => e.matchedItems),
          resolvedDomain
        ).length
      : deduplicated.length;
  const allMatchedDeduplicatedCount = Math.max(
    finalListings.length,
    rawAllMatchedDeduplicatedCount - postEnrichmentDropped
  );

  const anyClientSideFiltered =
    hasKeywordFilters || completedEntries.some((e) => e.result.totalCountScope !== undefined);

  const sumUpstreamTotalCount = completedEntries.reduce(
    (sum, e) => sum + (e.result.upstreamTotalCount ?? e.result.totalCount),
    0
  );

  const hadUnenrichedOrDropped =
    needsPreEnrichmentFilter &&
    (deduplicated.length > candidates.length || postEnrichmentDropped > 0);
  const hadPerQueryTruncation = completedEntries.some(
    (e) => e.cappedItems.length < e.matchedItems.length
  );

  const allSubQueriesExact =
    !partial &&
    !hadUnenrichedOrDropped &&
    !hadPerQueryTruncation &&
    offset + limit <= MAX_MULTI_QUERY_SUB_FETCH &&
    completedEntries.every((entry) => {
      const sub = entry.result;
      if (sub.partial) {
        return false;
      }
      const subHasMore = getHasMoreUpstream(sub);
      const effectiveSubLimit = Math.min(subQueryFetchLimit, sub.limit || subQueryFetchLimit);
      if (sub.totalCountScope === 'filtered_exact') {
        return sub.listings.length >= sub.totalCount;
      }
      if (sub.totalCountScope === 'filtered_window') {
        return false;
      }
      const subWindowExhausted =
        subHasMore === false ||
        (subHasMore === undefined &&
          sub.totalCount <= effectiveSubLimit &&
          sub.listings.length <= effectiveSubLimit);
      return (
        sub.totalCount <= effectiveSubLimit &&
        sub.listings.length <= effectiveSubLimit &&
        subWindowExhausted
      );
    });

  const maxSubMatchedCount = completedEntries.reduce((max, entry) => {
    const breakdown = breakdownByIndex.get(entry.queryIndex);
    return Math.max(max, breakdown?.matchedCount ?? entry.matchedItems.length);
  }, 0);

  const resolvedTotalCount = anyClientSideFiltered
    ? Math.max(allMatchedDeduplicatedCount, maxSubMatchedCount)
    : Math.max(...completedEntries.map((e) => e.result.totalCount), allMatchedDeduplicatedCount);

  const resolvedCategoryId = completedEntries.find(
    (e) => e.result.resolvedCategoryId !== undefined
  )?.result.resolvedCategoryId;
  const resolvedCityId = completedEntries.find(
    (e) => e.result.resolvedCityId !== undefined
  )?.result.resolvedCityId;
  const priceFilter = completedEntries.find(
    (e) => e.result.priceFilter !== undefined
  )?.result.priceFilter;

  return {
    platform: 'allegro_lokalnie',
    domain: resolvedDomain,
    query: searchQueries.join(', '),
    totalCount: resolvedTotalCount,
    ...(anyClientSideFiltered
      ? {
          upstreamTotalCount: Math.max(sumUpstreamTotalCount, resolvedTotalCount),
          totalCountScope: allSubQueriesExact ? 'filtered_exact' : 'filtered_window',
        }
      : {}),
    returnedCount: finalListings.length,
    offset,
    limit,
    ...(resolvedCategoryId !== undefined ? { resolvedCategoryId } : {}),
    ...(resolvedCityId !== undefined ? { resolvedCityId } : {}),
    ...(priceFilter !== undefined ? { priceFilter } : {}),
    ...(partial
      ? {
          partial: true,
          completedQueries: completedEntries.map((e) => e.query),
          ...(failedQuery !== undefined ? { failedQuery } : {}),
          skippedQueries: skippedQueries ?? [],
          ...(wafError !== undefined ? { wafError } : {}),
        }
      : {}),
    queryBreakdown,
    listings: finalListings,
  };
}

/**
 * Registers zero-auth Allegro Lokalnie search, browse, detail, seller, and autocomplete tools.
 */
export function registerSearchTools(
  server: McpServer,
  adapter: LokalnieAdapter,
  options: RegisterSearchToolsOptions = {}
): void {
  const mode = options.mode ?? 'full';
  const prefix = normalizeToolPrefix(options.toolPrefix);

  server.registerTool(
    `${prefix}search_listings_basic`,
    {
      title: 'Search Listings (Basic)',
      description:
        '[No login required] Fast, token-efficient Allegro Lokalnie search by keyword(s), price range (auto currency conversion), category, location, and offer type (default source="lokalnie"). Prefer one queries[] batch or sequential calls over parallel batched calls; use per_query_limit when mixing broad and niche queries.',
      inputSchema: {
        query: z.string().optional().describe('Search keywords (e.g. "thinkpad t480", "rtx 3060")'),
        queries: z
          .array(z.string().min(1))
          .max(10)
          .optional()
          .describe(
            'Batch multiple search queries into a single deduplicated result set (bounded single-pass ceiling: offset + limit <= 120 per sub-query; switch to single-query pagination or narrower queries for deeper paging)'
          ),
        per_query_limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Max listings contributed per sub-query when batching queries[] (1-50)'),
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe('Allegro Lokalnie domain (default: "allegrolokalnie.pl")'),
        source: z
          .enum(OFFER_SOURCES)
          .default('lokalnie')
          .describe('Source filter: "lokalnie" (default C2C), "allegro", or "all"'),
        offer_type: z
          .enum(OFFER_TYPES)
          .optional()
          .describe('Optional offer type filter: buy_now, bidding, or classified'),
        min_price: z.number().nonnegative().optional().describe('Minimum price filter'),
        max_price: z.number().nonnegative().optional().describe('Maximum price filter'),
        currency: z
          .string()
          .optional()
          .describe('Optional ISO 4217 currency code (e.g. "PLN", "EUR", "USD")'),
        exclude_terms: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Drop listings matching any whole token/phrase in the listing title (basic search parses SSR cards without descriptions; use search_listings with include_details=true to filter descriptions)'
          ),
        require_all_terms: z
          .array(z.string().min(1))
          .optional()
          .describe('Require all specified whole tokens/phrases in the listing title'),
        category: z
          .union([z.number(), z.string()])
          .optional()
          .describe('Optional category preset, leaf numeric ID, or canonical 2-segment slug'),
        location: z
          .union([z.number(), z.string()])
          .optional()
          .describe('Optional Polish city name or slug (e.g. "Warszawa", "krakow")'),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe(
            'Pagination offset (default: 0; for batched queries[], bounded single-pass ceiling is offset + limit <= 120 per sub-query)'
          ),
        sort_by: z
          .enum(SORT_OPTIONS)
          .default('newest')
          .describe('Sort order: newest, relevance, price_asc, price_desc, ending_soon, nearest'),
        limit: z.number().int().min(1).max(50).default(10).describe('Max results (1-50, default: 10)'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({
      query,
      queries,
      per_query_limit,
      domain,
      source,
      offer_type,
      min_price,
      max_price,
      currency,
      exclude_terms,
      require_all_terms,
      category,
      location,
      offset,
      sort_by,
      limit,
    }) =>
      executeToolHandler(async () => {
        const result = await executeSearchPipeline(adapter, {
          resolvedDomain: resolveSingleDomain(domain),
          searchQueries: resolveSearchQueries(query, queries),
          baseParams: {
            source,
            offerType: offer_type,
            minPrice: min_price,
            maxPrice: max_price,
            currency,
            categoryId: category,
            cityId: location,
          },
          limit,
          perQueryLimit: per_query_limit,
          offset,
          sortBy: sort_by,
          currency,
          excludeTerms: exclude_terms,
          requireAllTerms: require_all_terms,
        });
        return toBasicSearchResult(result);
      })
  );

  if (mode === 'full') {
    server.registerTool(
      `${prefix}search_listings`,
      {
        title: 'Search Listings (Advanced)',
        description:
          '[No login required] Advanced Allegro Lokalnie search with full filtering: condition (new, very_good, used, damaged), offer_type, source, location radius, seller_type, exclude_promoted, title_only, keyword boundary filters, deep detail enrichment, and base64 image inspection. Avoid firing multiple batched calls in parallel against SSR targets (prefer one queries[] batch or sequential calls); use per_query_limit and title_only=true when mixing generic and niche queries.',
        inputSchema: {
          query: z.string().optional().describe('Search keywords'),
          queries: z
            .array(z.string().min(1))
            .max(10)
            .optional()
            .describe(
              'Batch multiple queries into one deduplicated result set (bounded single-pass ceiling: offset + limit <= 120 per sub-query; switch to single-query pagination or narrower queries for deeper paging)'
            ),
          per_query_limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .describe('Max listings contributed per sub-query when batching queries[] (1-50)'),
          domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
          source: z
            .enum(OFFER_SOURCES)
            .default('lokalnie')
            .describe('Source filter: "lokalnie" (default), "allegro", or "all"'),
          offer_type: z
            .enum(OFFER_TYPES)
            .optional()
            .describe('Optional offer type filter: buy_now, bidding, or classified'),
          min_price: z.number().nonnegative().optional().describe('Minimum price filter'),
          max_price: z.number().nonnegative().optional().describe('Maximum price filter'),
          currency: z.string().optional().describe('ISO 4217 currency code'),
          include_details: z
            .boolean()
            .optional()
            .describe('Enrich each returned offer with full description, parameters, and delivery'),
          include_images: z
            .boolean()
            .optional()
            .describe('Download listing photos as base64 image content blocks (enables include_details)'),
          max_images_per_listing: z
            .number()
            .int()
            .min(1)
            .max(10)
            .default(2)
            .describe('Max images per listing when include_images=true (1-10, default: 2)'),
          sort_by: z.enum(SORT_OPTIONS).default('newest').describe('Sorting order'),
          limit: z.number().int().min(1).max(50).default(20).describe('Max results (1-50, default: 20)'),
          offset: z
            .number()
            .int()
            .min(0)
            .default(0)
            .describe(
              'Pagination offset (default: 0; for batched queries[], bounded single-pass ceiling is offset + limit <= 120 per sub-query)'
            ),
          category: z
            .union([z.number(), z.string()])
            .optional()
            .describe('Category preset (e.g. "gpus", "laptops"), numeric ID, or 2-segment path'),
          location: z
            .union([z.number(), z.string()])
            .optional()
            .describe('Polish city name or slug'),
          distance_km: z.number().nonnegative().optional().describe('Search radius in km around city'),
          delivery_only: z.boolean().optional().describe('Only return offers supporting delivery'),
          condition: z
            .enum(ITEM_CONDITIONS)
            .optional()
            .describe('Item condition filter: new, very_good, used, or damaged'),
          seller_type: z.enum(SELLER_TYPES).optional().describe('Seller filter: private or business'),
          exclude_promoted: z.boolean().optional().describe('Filter out promoted slots'),
          title_only: z
            .boolean()
            .optional()
            .describe('Require all query tokens to match inside the offer title'),
          exclude_terms: z
            .array(z.string().min(1))
            .optional()
            .describe(
              'Drop listings containing any whole term/phrase in the listing title (and also in the description when include_details=true)'
            ),
          require_all_terms: z
            .array(z.string().min(1))
            .optional()
            .describe('Require all whole terms/phrases in title'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({
        query,
        queries,
        per_query_limit,
        domain,
        source,
        offer_type,
        min_price,
        max_price,
        currency,
        include_details,
        include_images,
        max_images_per_listing,
        sort_by,
        limit,
        offset,
        category,
        location,
        distance_km,
        delivery_only,
        condition,
        seller_type,
        exclude_promoted,
        title_only,
        exclude_terms,
        require_all_terms,
      }) =>
        executeToolHandler(async () => {
          const finalResult = await executeSearchPipeline(adapter, {
            resolvedDomain: resolveSingleDomain(domain),
            searchQueries: resolveSearchQueries(query, queries),
            baseParams: {
              source,
              offerType: offer_type,
              minPrice: min_price,
              maxPrice: max_price,
              currency,
              includeDetails: Boolean(include_details || include_images),
              categoryId: category,
              cityId: location,
              distanceKm: distance_km,
              deliveryOnly: delivery_only,
              condition,
              sellerType: seller_type,
              excludePromoted: exclude_promoted,
              titleOnly: title_only,
            },
            limit,
            perQueryLimit: per_query_limit,
            offset,
            sortBy: sort_by,
            currency,
            excludeTerms: exclude_terms,
            requireAllTerms: require_all_terms,
          });

          if (include_images && !(finalResult.partial && finalResult.wafError)) {
            try {
              const imageBlocks = await adapter.fetchListingImageBlocks(finalResult.listings, {
                maxImagesPerListing: max_images_per_listing,
                maxTotalImages: 20,
              });
              return withExtraContent(finalResult, imageBlocks);
            } catch (error) {
              if (error instanceof LokalnieWafError) {
                return {
                  ...finalResult,
                  partial: true,
                  wafError: finalResult.wafError ?? error.toJSON(),
                };
              }
              throw error;
            }
          }

          return finalResult;
        })
    );
  }

  server.registerTool(
    `${prefix}get_listing_details`,
    {
      title: 'Get Listing Details',
      description:
        '[No login required] Retrieve full details for an Allegro Lokalnie listing by offer UUID, slug, or URL, including description, parameters, photos, delivery options, seller details, and SSR bidding state.',
      inputSchema: {
        listing_id: z
          .string()
          .min(1)
          .describe('Offer UUID, slug, or https://allegrolokalnie.pl/oferta/<slug> URL'),
        domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
        include_images: z
          .boolean()
          .optional()
          .describe('Download photos and attach them as base64 image blocks (<= 5 MiB total)'),
        max_images: z
          .number()
          .int()
          .min(1)
          .max(20)
          .default(5)
          .describe('Max photos to attach when include_images=true (1-20, default: 5)'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ listing_id, domain, include_images, max_images }) =>
      executeToolHandler(async () => {
        const effectiveDomain = extractDomainFromUrl(listing_id) ?? resolveSingleDomain(domain);
        const details = await adapter.getListingDetails(listing_id, effectiveDomain);

        if (include_images) {
          try {
            const imageBlocks = await adapter.fetchListingImageBlocks([details], {
              maxImagesPerListing: max_images,
              maxTotalImages: max_images,
            });
            return withExtraContent(details, imageBlocks);
          } catch (error) {
            if (error instanceof LokalnieWafError) {
              logger.warn(
                `WAF blocked image download for listing ${details.id}; returning partial details without images.`
              );
              return {
                ...details,
                partial: true,
                wafError: error.toJSON(),
              };
            }
            throw error;
          }
        }

        return details;
      })
  );

  if (mode === 'full') {
    server.registerTool(
      `${prefix}get_seller_listings`,
      {
        title: 'Get Seller Listings',
        description:
          '[No login required] Retrieve all active listings published by an Allegro Lokalnie seller (by username, Client:<id>, or /uzytkownik/<handle> URL), with optional B2C CompanyDetails lookup.',
        inputSchema: {
          user_id: z
            .union([z.string().trim().min(1), z.number().int().positive()])
            .describe('Seller username (e.g. "polo08"), "Client:119157391", or /uzytkownik/... URL'),
          domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
          limit: z.number().int().min(1).max(50).default(20).describe('Max listings (1-50, default: 20)'),
          offset: z.number().int().min(0).default(0).describe('Pagination offset (default: 0)'),
          include_company_info: z
            .boolean()
            .optional()
            .describe('Fetch optional GraphQL CompanyDetails for business sellers'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ user_id, domain, limit, offset, include_company_info }) =>
        executeToolHandler(async () => {
          const resolvedDomain = resolveSingleDomain(domain);
          return adapter.getSellerListings({
            userId: user_id,
            domain: resolvedDomain,
            limit,
            offset,
            includeCompanyInfo: include_company_info,
          });
        })
    );

    server.registerTool(
      `${prefix}get_similar_listings`,
      {
        title: 'Get Similar Listings',
        description:
          '[No login required] Retrieve similar active listings from GET /api/similar_offers for an Allegro Lokalnie offer UUID, slug, or URL.',
        inputSchema: {
          listing_id: z
            .string()
            .min(1)
            .describe('Offer UUID, slug, or https://allegrolokalnie.pl/oferta/<slug> URL'),
          domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
          limit: z.number().int().min(1).max(30).default(10).describe('Max similar listings (1-30, default: 10)'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ listing_id, domain, limit }) =>
        executeToolHandler(async () => {
          const effectiveDomain = extractDomainFromUrl(listing_id) ?? resolveSingleDomain(domain);
          const listings = await adapter.getSimilarListings({
            listingId: listing_id,
            domain: effectiveDomain,
            limit,
          });
          return {
            platform: 'allegro_lokalnie',
            domain: effectiveDomain,
            returnedCount: listings.length,
            listings,
          };
        })
    );

    server.registerTool(
      `${prefix}suggest_locations_and_categories`,
      {
        title: 'Suggest Locations and Categories',
        description:
          '[No login required] Query Allegro Lokalnie public autocomplete (GraphQL /mobile_api citiesSuggestions & searchSuggestions) to resolve valid Polish city slugs and category paths before searching.',
        inputSchema: {
          phrase: z.string().min(1).describe('City prefix or search keyword (e.g. "Warsz", "thinkpad")'),
          type: z
            .enum(['both', 'cities', 'categories'])
            .default('both')
            .describe('Suggestion scope: both (default), cities, or categories'),
          domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ phrase, type, domain }) =>
        executeToolHandler(async () => {
          const resolvedDomain = resolveSingleDomain(domain);
          const suggestions = await adapter.suggestLocationsAndCategories(phrase, resolvedDomain, type);
          return {
            platform: 'allegro_lokalnie',
            domain: resolvedDomain,
            phrase: phrase.trim(),
            ...suggestions,
          };
        })
    );
  }
}

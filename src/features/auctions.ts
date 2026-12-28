/**
 * @fileoverview Allegro Lokalnie auction discovery, SSR-fallback bidding status,
 * active/won bids listing, and 6-layer guarded `place_bid` service.
 */

import type { LokalnieAdapter } from '../adapters/lokalnie.js';
import type { AuthManager } from '../auth/manager.js';
import { resolveCategoryPath } from '../config/categories.js';
import { DEFAULT_DOMAIN, type LokalnieDomain } from '../config/domains.js';
import type { LokalnieHttpClient } from '../http/client.js';
import { LokalnieApiError, LokalnieAuthError, LokalnieError, LokalnieWafError } from '../http/errors.js';
import { parseBoughtTransactionsHtml, parseMyBiddingHtml } from '../parsers/account.parser.js';
import { parseListingPageHtml } from '../parsers/listing.parser.js';
import type { RawBiddingApiResponse } from '../types/api.js';
import type {
  NormalizedBiddingStatus,
  NormalizedListingSummary,
  NormalizedMyBidItem,
  PlaceBidParams,
  PlaceBidResult,
} from '../types/domain.js';
import {
  convertPriceExact,
  convertPriceFilter,
  filterListingsByConvertedPrice,
  safeConvertPrice,
} from '../utils/currency.js';
import {
  computeAuctionTiming,
  computeMinimalNextBidCents,
  filterListingKeywords,
  groszeToPln,
  parseListingIdOrUrl,
  plnToGrosze,
} from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import { LruCache } from '../utils/lru-cache.js';

export interface DiscoverEndingAuctionsParams<TDomain extends string = LokalnieDomain> {
  category?: number | string;
  query?: string;
  domain?: TDomain;
  maxMinutesLeft?: number;
  minPrice?: number;
  maxPrice?: number;
  currency?: string;
  maxPages?: number;
  excludeTerms?: string[];
  requireAllTerms?: string[];
  excludePromoted?: boolean;
  limit?: number;
}

export interface DiscoverEndingAuctionsResult<TDomain extends string = LokalnieDomain> {
  platform: 'allegro_lokalnie';
  domain: TDomain;
  maxMinutesLeft: number;
  pagesSwept: number;
  totalScanned: number;
  totalMatching: number;
  returnedCount: number;
  partial?: boolean;
  wafError?: Record<string, unknown>;
  listings: NormalizedListingSummary<TDomain>[];
}

export interface ListMyBidsResult<TDomain extends string = LokalnieDomain> {
  platform: 'allegro_lokalnie';
  domain: TDomain;
  totalCount: number;
  returnedCount: number;
  bids: NormalizedMyBidItem<TDomain>[];
}

/**
 * Provides auction sweep discovery, SSR/authenticated bidding inspection,
 * active/won bid history, and defense-in-depth guarded bid placement.
 */
export class AuctionsService {
  private readonly adapter: LokalnieAdapter;
  private readonly httpClient: LokalnieHttpClient;
  private readonly authManager: AuthManager;
  private readonly now: () => number;
  private readonly bidIdempotencyCache = new LruCache<string, PlaceBidResult<LokalnieDomain>>(
    200,
    15 * 60_000
  );
  private readonly inFlightBids = new Map<string, Promise<PlaceBidResult<LokalnieDomain>>>();

  constructor(options: {
    adapter: LokalnieAdapter;
    httpClient: LokalnieHttpClient;
    authManager: AuthManager;
    now?: () => number;
  }) {
    this.adapter = options.adapter;
    this.httpClient = options.httpClient;
    this.authManager = options.authManager;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Sweeps `1..maxPages` of narrow 2-segment categories or search queries (`typ=licytacja`)
   * and returns non-ended auctions closing within `maxMinutesLeft`, sorted soonest first.
   */
  public async discoverEndingAuctions(
    params: DiscoverEndingAuctionsParams<LokalnieDomain> = {}
  ): Promise<DiscoverEndingAuctionsResult<LokalnieDomain>> {
    const domain = params.domain ?? DEFAULT_DOMAIN;
    const categoryPath = resolveCategoryPath(params.category);
    const maxMinutesLeft = Math.max(1, params.maxMinutesLeft ?? 120);
    const maxPages = Math.min(5, Math.max(1, params.maxPages ?? 3));
    const limit = Math.min(50, Math.max(1, params.limit ?? 20));
    const nowMs = this.now();

    const priceConversion = convertPriceFilter(
      params.minPrice,
      params.maxPrice,
      params.currency,
      'PLN'
    );

    const seenIds = new Set<string>();
    const scannedListings: NormalizedListingSummary<LokalnieDomain>[] = [];
    let pagesSwept = 0;
    let partial = false;
    let wafError: Record<string, unknown> | undefined;

    for (let page = 1; page <= maxPages; page++) {
      const { url, searchParams } = this.adapter.buildSearchUrl({
        domain,
        query: params.query,
        categoryPath,
        page,
        params: {
          query: params.query,
          domain,
          source: 'lokalnie',
          offerType: 'bidding',
          sortBy: 'newest',
        },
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
        if (error instanceof LokalnieWafError && pagesSwept > 0) {
          partial = true;
          wafError = error.toJSON();
          logger.warn(
            `WAF blocked ending-auctions sweep on page ${page}/${maxPages} after scanning ${pagesSwept} page(s); returning partial results.`
          );
          break;
        }
        throw error;
      }
      pagesSwept += 1;

      const parsed = parseListingPageHtml(response.body, domain);
      for (const item of parsed.listings) {
        if (!seenIds.has(item.id)) {
          seenIds.add(item.id);
          scannedListings.push(item);
        }
      }

      if (!parsed.navigation?.has_next_page || parsed.listings.length === 0) {
        break;
      }
    }

    const maxRemainingSec = maxMinutesLeft * 60;
    let matching: NormalizedListingSummary<LokalnieDomain>[] = [];

    for (const item of scannedListings) {
      if (params.excludePromoted && item.isPromoted) {
        continue;
      }
      if (!item.endingAt) {
        continue;
      }
      const timing = computeAuctionTiming(item.endingAt, nowMs);
      if (timing.isEnded || timing.remainingSeconds > maxRemainingSec) {
        continue;
      }
      matching.push({
        ...item,
        endingInSeconds: timing.remainingSeconds,
      });
    }

    if (priceConversion?.effectiveMinPrice !== undefined) {
      matching = matching.filter(
        (item) =>
          item.price.amount !== null && item.price.amount >= priceConversion.effectiveMinPrice!
      );
    }
    if (priceConversion?.effectiveMaxPrice !== undefined) {
      matching = matching.filter(
        (item) =>
          item.price.amount !== null && item.price.amount <= priceConversion.effectiveMaxPrice!
      );
    }
    if (priceConversion) {
      matching = filterListingsByConvertedPrice(matching, priceConversion);
    }

    matching = filterListingKeywords(matching, {
      excludeTerms: params.excludeTerms,
      requireAllTerms: params.requireAllTerms,
    });

    const targetCurrency = params.currency?.trim().toUpperCase();
    if (targetCurrency) {
      matching = matching.map((item) => {
        const isConverted = targetCurrency !== item.price.currency.toUpperCase();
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
              targetCurrency
            );
          } catch {
            convertedAmount = safeConvertPrice(
              item.price.amount,
              item.price.currency,
              targetCurrency
            );
          }
        }
        return {
          ...item,
          price: {
            ...item.price,
            convertedAmount,
            convertedCurrency: targetCurrency,
            targetCurrency,
            isConverted,
          },
        };
      });
    }

    matching.sort((a, b) => {
      const remA = a.endingInSeconds ?? Number.MAX_SAFE_INTEGER;
      const remB = b.endingInSeconds ?? Number.MAX_SAFE_INTEGER;
      if (remA !== remB) {
        return remA - remB;
      }
      return a.id.localeCompare(b.id);
    });

    const sliced = matching.slice(0, limit);
    return {
      platform: 'allegro_lokalnie',
      domain,
      maxMinutesLeft,
      pagesSwept,
      totalScanned: scannedListings.length,
      totalMatching: matching.length,
      returnedCount: sliced.length,
      ...(partial ? { partial: true } : {}),
      ...(wafError ? { wafError } : {}),
      listings: sliced,
    };
  }

  /**
   * Retrieves live auction bidding status. Uses `GET /api/offers/biddings/{id}` when
   * authenticated and transparently falls back to anonymous SSR HTML otherwise.
   * Never calls `/api/offers/biddings/{id}` on non-bidding (`buy_now` / `classified`) offers.
   */
  public async getBiddingStatus(
    listingIdOrUrl: string,
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<NormalizedBiddingStatus<LokalnieDomain>> {
    return this.fetchBiddingStatusInternal(listingIdOrUrl, domain, true);
  }

  private async fetchBiddingStatusInternal(
    listingIdOrUrl: string,
    domain: LokalnieDomain,
    allowSsrFallbackOnAuthFailure: boolean
  ): Promise<NormalizedBiddingStatus<LokalnieDomain>> {
    const hintDomain = parseListingIdOrUrl(listingIdOrUrl).detectedDomain ?? domain;
    let preHydrationAuthFailed = false;
    if (
      !allowSsrFallbackOnAuthFailure ||
      (await this.authManager.isAuthenticatedHint(hintDomain))
    ) {
      try {
        // Hydrate CookieJar & verified userId cleanly on cold start (env or stored session)
        await this.authManager.ensureAuthenticatedSession(hintDomain);
      } catch (error) {
        if (!allowSsrFallbackOnAuthFailure || error instanceof LokalnieWafError) {
          throw error;
        }
        const isAuthFailure =
          error instanceof LokalnieAuthError ||
          (error instanceof LokalnieApiError &&
            (error.statusCode === 401 || error.statusCode === 403));
        if (!isAuthFailure) {
          throw error;
        }
        logger.warn(
          `Pre-hydration auth check failed for ${hintDomain}; falling back to anonymous SSR state.`
        );
        preHydrationAuthFailed = true;
      }
    }

    const { domain: effectiveDomain, parsed } = await this.adapter.fetchAndParseOfferPage(
      listingIdOrUrl,
      domain
    );
    const { details, rawBiddingIsland } = parsed;

    if (details.offerType !== 'bidding') {
      throw new LokalnieError(
        `Offer "${details.id || listingIdOrUrl}" has offer_type="${details.offerType ?? 'unknown'}", not "bidding". Bidding endpoints only support auctions (licytacja).`,
        'INVALID_PARAMETERS'
      );
    }

    const ssrBidding = details.bidding;
    const nowMs = this.now();

    if (
      !preHydrationAuthFailed &&
      (!allowSsrFallbackOnAuthFailure ||
        (await this.authManager.isAuthenticatedHint(effectiveDomain)))
    ) {
      try {
        // Hydrate CookieJar & verified userId cleanly on cold start (env or stored session)
        const runAuthedFetch = async (authState: { userId?: string; csrfToken?: string }) => {
          try {
            const apiRes = await this.httpClient.requestJson<RawBiddingApiResponse>({
              url: `https://${effectiveDomain}/api/offers/biddings/${details.id}`,
              domain: effectiveDomain,
              followRedirect: false,
              manualRedirects: false,
            });
            return { authState, apiRes };
          } catch (error) {
            if (
              error instanceof LokalnieApiError &&
              error.statusCode >= 300 &&
              error.statusCode < 400
            ) {
              throw new LokalnieAuthError(
                `Authentication required for bidding status on ${effectiveDomain} (HTTP ${error.statusCode} redirect).`,
                { cause: error }
              );
            }
            throw error;
          }
        };

        const { authState, apiRes } = allowSsrFallbackOnAuthFailure
          ? await this.authManager.withAuthRetry(effectiveDomain, runAuthedFetch)
          : await runAuthedFetch(await this.authManager.ensureAuthenticatedSession(effectiveDomain));

        const currentUserId = authState.userId;
        const hasExistingBids = Boolean(
          apiRes.leader_id ||
            (rawBiddingIsland?.bidsCount ?? ssrBidding?.bidsCount ?? 0) > 0 ||
            (rawBiddingIsland?.biddersCount ?? ssrBidding?.biddersCount ?? 0) > 0
        );
        const minimalNextBidCents = computeMinimalNextBidCents(
          apiRes.current_price_cents,
          hasExistingBids
        );
        const timing = computeAuctionTiming(apiRes.end_datetime, nowMs);
        const isWinning = currentUserId
          ? apiRes.leader_id
            ? apiRes.leader_id === currentUserId
            : false
          : null;

        return {
          platform: 'allegro_lokalnie',
          domain: effectiveDomain,
          offerId: apiRes.offer_id || details.id,
          ...(details.slug ? { slug: details.slug } : {}),
          url: details.url,
          source: 'authenticated_api',
          currentPriceCents: apiRes.current_price_cents,
          currentPricePln: groszeToPln(apiRes.current_price_cents),
          minimalNextBidCents,
          minimalNextBidPln: groszeToPln(minimalNextBidCents),
          ...(rawBiddingIsland?.bidsCount !== undefined
            ? { bidsCount: rawBiddingIsland.bidsCount }
            : ssrBidding?.bidsCount !== undefined
              ? { bidsCount: ssrBidding.bidsCount }
              : {}),
          ...(rawBiddingIsland?.biddersCount !== undefined
            ? { biddersCount: rawBiddingIsland.biddersCount }
            : ssrBidding?.biddersCount !== undefined
              ? { biddersCount: ssrBidding.biddersCount }
              : {}),
          endDatetime: apiRes.end_datetime,
          remainingSeconds: timing.remainingSeconds,
          isEnded: timing.isEnded,
          isAvailable: rawBiddingIsland?.isAvailable ?? !timing.isEnded,
          sellerId: apiRes.seller_id,
          leaderId: apiRes.leader_id,
          currentUserHighestBidCents: apiRes.current_user_highest_bid_cents,
          isParticipating: apiRes.is_participating,
          isWinning,
        };
      } catch (error) {
        if (!allowSsrFallbackOnAuthFailure || error instanceof LokalnieWafError) {
          throw error;
        }
        const isAuthFailure =
          error instanceof LokalnieAuthError ||
          (error instanceof LokalnieApiError &&
            (error.statusCode === 401 || error.statusCode === 403));
        if (!isAuthFailure) {
          throw error;
        }
        logger.warn(
          `Authenticated bidding endpoint returned auth error for ${details.id}; falling back to anonymous SSR state.`
        );
      }
    }

    if (!ssrBidding) {
      throw new LokalnieError(
        `Could not extract bidding state from offer SSR HTML for "${listingIdOrUrl}".`,
        'UPSTREAM_PARSE_ERROR'
      );
    }

    const recomputedTiming = computeAuctionTiming(ssrBidding.endDatetime, nowMs);
    return {
      ...ssrBidding,
      remainingSeconds: recomputedTiming.remainingSeconds,
      isEnded: recomputedTiming.isEnded,
    };
  }

  /**
   * Executes a guarded auction bid with 6 defense-in-depth safety layers:
   * 1. Exact integer grosze math (`<= 2` decimals)
   * 2. Live verified auth + CSRF token + live `/api/offers/biddings/{id}` status
   * 3. Own-offer, ended, and unavailable auction rejections
   * 4. `skip_if_winning` (default `true`)
   * 5. `max_price_limit_pln` AND non-overridable `LOKALNIE_MAX_BID_PLN` ceiling enforcement
   * 6. `idempotency_key` deduplication, `dry_run: true` default, AND `LOKALNIE_ALLOW_LIVE_BIDDING=true` gate
   */
  public async placeBid(params: PlaceBidParams): Promise<PlaceBidResult<LokalnieDomain>> {
    const domain = params.domain ?? DEFAULT_DOMAIN;
    const dryRun = params.dryRun ?? true;
    const rawIdemKey = params.idempotencyKey?.trim();
    const requestFlightKey =
      rawIdemKey && !dryRun ? `live:${domain}:${params.listingId.trim()}:${rawIdemKey}` : undefined;

    if (requestFlightKey) {
      const cachedEarly = this.bidIdempotencyCache.get(requestFlightKey);
      if (cachedEarly) {
        return { ...cachedEarly, deduplicated: true };
      }
      const inFlight = this.inFlightBids.get(requestFlightKey);
      if (inFlight) {
        const res = await inFlight;
        return { ...res, deduplicated: true };
      }
    }

    const flightRef: { promise?: Promise<PlaceBidResult<LokalnieDomain>> } = {};
    const executePromise = this.executePlaceBid(
      params,
      domain,
      dryRun,
      rawIdemKey,
      requestFlightKey,
      flightRef
    );
    flightRef.promise = executePromise;
    if (requestFlightKey) {
      this.inFlightBids.set(requestFlightKey, executePromise);
    }
    try {
      return await executePromise;
    } finally {
      if (requestFlightKey) {
        this.inFlightBids.delete(requestFlightKey);
      }
    }
  }

  private async executePlaceBid(
    params: PlaceBidParams,
    domain: LokalnieDomain,
    dryRun: boolean,
    rawIdemKey: string | undefined,
    requestFlightKey: string | undefined,
    flightRef: { promise?: Promise<PlaceBidResult<LokalnieDomain>> }
  ): Promise<PlaceBidResult<LokalnieDomain>> {
    const skipIfWinning = params.skipIfWinning ?? true;

    // 1. Validate exact grosze precision
    const maxLimitCents = plnToGrosze(params.maxPriceLimitPln, 'max_price_limit_pln');
    const explicitBidCents =
      params.bidAmountPln !== undefined
        ? plnToGrosze(params.bidAmountPln, 'bid_amount_pln')
        : undefined;

    let serverCeilingCents: number | undefined;
    const rawServerCeiling = process.env.LOKALNIE_MAX_BID_PLN?.trim();
    if (rawServerCeiling) {
      const parsedCeiling = Number(rawServerCeiling);
      serverCeilingCents = plnToGrosze(parsedCeiling, 'LOKALNIE_MAX_BID_PLN');
    }

    // 2-3. Live authenticated session, CSRF token & authoritative live bidding status
    // (single-flight retry once on auth failure BEFORE submitting live PUT mutation)
    const { authState, csrfToken, biddingStatus } = await this.authManager.withAuthRetry(
      domain,
      async (session) => {
        const token = await this.authManager.ensureCsrfToken(domain);
        const status = await this.fetchBiddingStatusInternal(params.listingId, domain, false);
        if (status.source !== 'authenticated_api') {
          throw new LokalnieAuthError(
            `Authenticated bidding API access is required to place or simulate bids on ${domain}.`
          );
        }
        return { authState: session, csrfToken: token, biddingStatus: status };
      },
      { allowRetryOnAuthFailure: true }
    );

    const offerIdemKey =
      rawIdemKey && !dryRun ? `live:${domain}:${biddingStatus.offerId}:${rawIdemKey}` : undefined;
    let registeredCanonicalKey: string | undefined;
    if (offerIdemKey) {
      const existing = this.bidIdempotencyCache.get(offerIdemKey);
      if (existing) {
        return { ...existing, deduplicated: true };
      }
      if (offerIdemKey !== requestFlightKey) {
        const canonicalInFlight = this.inFlightBids.get(offerIdemKey);
        if (canonicalInFlight) {
          const res = await canonicalInFlight;
          return { ...res, deduplicated: true };
        }
        this.inFlightBids.set(offerIdemKey, flightRef.promise!);
        registeredCanonicalKey = offerIdemKey;
      }
    }

    try {
      if (biddingStatus.sellerId && authState.userId && biddingStatus.sellerId === authState.userId) {
        throw new LokalnieError('Cannot place a bid on your own auction listing.', 'INVALID_PARAMETERS');
      }
      if (biddingStatus.isEnded) {
        throw new LokalnieError(
          `Auction ${biddingStatus.offerId} has already ended.`,
          'AUCTION_ENDED'
        );
      }
      if (!biddingStatus.isAvailable) {
        throw new LokalnieError(
          `Auction ${biddingStatus.offerId} is no longer available for bidding.`,
          'AUCTION_UNAVAILABLE'
        );
      }

      // Compute intended bid amount BEFORE skip_if_winning? Wait: if already winning, skip cleanly!
      const bidAmountCents = explicitBidCents ?? biddingStatus.minimalNextBidCents;
      const bidAmountPln = groszeToPln(bidAmountCents);

      // 4. Skip if user is already highest bidder
      if (skipIfWinning && biddingStatus.isWinning === true) {
        return {
          platform: 'allegro_lokalnie',
          domain,
          offerId: biddingStatus.offerId,
          dryRun,
          placed: false,
          skippedReason: 'already_winning',
          bidAmountCents,
          bidAmountPln,
          maxPriceLimitCents: maxLimitCents,
          currentPriceCents: biddingStatus.currentPriceCents,
          minimalNextBidCents: biddingStatus.minimalNextBidCents,
          biddingStatus,
        };
      }

      // 5. Minimal increment + explicit limit + global ceiling checks
      if (bidAmountCents < biddingStatus.minimalNextBidCents) {
        throw new LokalnieError(
          `Bid amount ${bidAmountPln} PLN (${bidAmountCents} grosze) is below minimum valid next bid ${biddingStatus.minimalNextBidPln} PLN (${biddingStatus.minimalNextBidCents} grosze).`,
          'BID_TOO_LOW'
        );
      }

      if (bidAmountCents > maxLimitCents) {
        throw new LokalnieError(
          `Computed/requested bid ${bidAmountPln} PLN exceeds caller max_price_limit_pln (${params.maxPriceLimitPln} PLN).`,
          'BID_EXCEEDS_LIMIT'
        );
      }

      if (serverCeilingCents !== undefined && bidAmountCents > serverCeilingCents) {
        throw new LokalnieError(
          `Bid ${bidAmountPln} PLN exceeds server LOKALNIE_MAX_BID_PLN safety ceiling (${groszeToPln(serverCeilingCents)} PLN).`,
          'BID_EXCEEDS_SERVER_CEILING'
        );
      }

      // 6. Dual dry-run + LOKALNIE_ALLOW_LIVE_BIDDING server policy gates
      if (dryRun) {
        return {
          platform: 'allegro_lokalnie',
          domain,
          offerId: biddingStatus.offerId,
          dryRun: true,
          placed: false,
          skippedReason: 'dry_run',
          bidAmountCents,
          bidAmountPln,
          maxPriceLimitCents: maxLimitCents,
          currentPriceCents: biddingStatus.currentPriceCents,
          minimalNextBidCents: biddingStatus.minimalNextBidCents,
          biddingStatus,
        };
      }

      if (process.env.LOKALNIE_ALLOW_LIVE_BIDDING?.trim().toLowerCase() !== 'true') {
        throw new LokalnieError(
          'Live bidding is disabled by server configuration. Set LOKALNIE_ALLOW_LIVE_BIDDING=true to permit live PUT /api/offers/biddings/{id} calls.',
          'LIVE_BIDDING_DISABLED'
        );
      }

      await this.httpClient.requestJson<unknown>({
        url: `https://${domain}/api/offers/biddings/${biddingStatus.offerId}`,
        method: 'PUT',
        domain,
        json: { price_cents: bidAmountCents },
        maxRetries: 0,
        followRedirect: false,
        manualRedirects: false,
        headers: {
          'X-CSRF-Token': csrfToken,
          Accept: 'application/json',
        },
      });

      const result: PlaceBidResult<LokalnieDomain> = {
        platform: 'allegro_lokalnie',
        domain,
        offerId: biddingStatus.offerId,
        dryRun: false,
        placed: true,
        bidAmountCents,
        bidAmountPln,
        maxPriceLimitCents: maxLimitCents,
        currentPriceCents: biddingStatus.currentPriceCents,
        minimalNextBidCents: biddingStatus.minimalNextBidCents,
        biddingStatus,
      };

      if (offerIdemKey) {
        this.bidIdempotencyCache.set(offerIdemKey, result);
      }
      if (requestFlightKey && requestFlightKey !== offerIdemKey) {
        this.bidIdempotencyCache.set(requestFlightKey, result);
      }

      return result;
    } finally {
      if (registeredCanonicalKey) {
        this.inFlightBids.delete(registeredCanonicalKey);
      }
    }
  }

  /**
   * Lists the authenticated user's active auction bids (`/konto/oferty/licytuje`)
   * and optionally won purchases (`/konto/oferty/kupione`).
   */
  public async listMyBids(options: {
    domain?: LokalnieDomain;
    includeWon?: boolean;
    limit?: number;
  } = {}): Promise<ListMyBidsResult<LokalnieDomain>> {
    const domain = options.domain ?? DEFAULT_DOMAIN;
    const includeWon = options.includeWon ?? true;
    const limit = Math.min(50, Math.max(1, options.limit ?? 20));

    const activeHtml = await this.authManager.fetchAuthenticatedHtml(
      `https://${domain}/konto/oferty/licytuje`,
      domain
    );
    const combined: NormalizedMyBidItem<LokalnieDomain>[] = [
      ...parseMyBiddingHtml(activeHtml, domain),
    ];

    if (includeWon) {
      const boughtHtml = await this.authManager.fetchAuthenticatedHtml(
        `https://${domain}/konto/oferty/kupione`,
        domain
      );
      combined.push(...parseBoughtTransactionsHtml(boughtHtml, domain));
    }

    const sliced = combined.slice(0, limit);
    return {
      platform: 'allegro_lokalnie',
      domain,
      totalCount: combined.length,
      returnedCount: sliced.length,
      bids: sliced,
    };
  }
}

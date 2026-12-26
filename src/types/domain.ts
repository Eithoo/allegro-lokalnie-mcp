/**
 * @fileoverview Normalized cross-MCP domain models for `allegro-lokalnie-mcp`.
 *
 * Preserves exact property parity with `olx-mcp-light/src/types/domain.ts` (`platform`,
 * `<TDomain>` generics, `BasicListingSummary`, `NormalizedListingSummary`,
 * `NormalizedListingDetails`, `NormalizedSearchResult`) while adding Allegro Lokalnie
 * auction, bidding, and saved-search types.
 */

import type { LokalnieDomain } from '../config/domains.js';

/**
 * Canonical platform identifier for Allegro Lokalnie in multi-platform compositions.
 */
export type LokalniePlatform = 'allegro_lokalnie';

/**
 * Supported listing sort orders across Allegro Lokalnie tools.
 */
export const SORT_OPTIONS = [
  'newest',
  'relevance',
  'price_asc',
  'price_desc',
  'ending_soon',
  'nearest',
] as const;
export type SortOption = (typeof SORT_OPTIONS)[number];

/**
 * Native Allegro Lokalnie offer transaction types.
 */
export const OFFER_TYPES = ['buy_now', 'bidding', 'classified'] as const;
export type OfferType = (typeof OFFER_TYPES)[number];

/**
 * Upstream source filter (`lokalnie` strips commercial `allegro.pl` B2C clutter by default).
 */
export const OFFER_SOURCES = ['lokalnie', 'allegro', 'all'] as const;
export type OfferSource = (typeof OFFER_SOURCES)[number];

/**
 * Standardized physical item condition values (OLX parity + Allegro `very_good`).
 */
export const ITEM_CONDITIONS = ['new', 'very_good', 'used', 'damaged'] as const;
export type SearchCondition = (typeof ITEM_CONDITIONS)[number];
export type ItemCondition = SearchCondition;

/**
 * Seller account classification filters.
 */
export const SELLER_TYPES = ['private', 'business'] as const;
export type SellerType = (typeof SELLER_TYPES)[number];

/**
 * Input parameters for `searchListings` across `LokalnieAdapter`.
 */
export interface SearchListingsParams<TDomain extends string = LokalnieDomain> {
  query?: string;
  domain?: TDomain;
  source?: OfferSource;
  offerType?: OfferType;
  minPrice?: number;
  maxPrice?: number;
  currency?: string;
  includeDetails?: boolean;
  sortBy?: SortOption;
  limit?: number;
  offset?: number;
  categoryId?: number | string;
  cityId?: number | string;
  regionId?: number | string;
  distanceKm?: number;
  deliveryOnly?: boolean;
  condition?: SearchCondition;
  sellerType?: SellerType;
  excludePromoted?: boolean;
  titleOnly?: boolean;
}

/**
 * Metadata describing how a user-supplied price filter was applied or converted.
 */
export interface ConvertedPriceFilter {
  originalMinPrice?: number;
  originalMaxPrice?: number;
  originalCurrency: string;
  effectiveMinPrice?: number;
  effectiveMaxPrice?: number;
  targetCurrency: string;
  isConverted: boolean;
}

/**
 * Normalized price representation across currencies and transaction types.
 */
export interface NormalizedPrice {
  amount: number | null;
  previousAmount?: number | null;
  currency: string;
  display: string;
  negotiable: boolean;
  free: boolean;
  exchange: boolean;
  convertedAmount?: number | null;
  convertedCurrency?: string;
  targetCurrency?: string;
  isConverted?: boolean;
}

/**
 * Normalized geographic metadata for a listing.
 */
export interface NormalizedLocation {
  city?: string;
  region?: string;
  district?: string;
  fullLocation: string;
  latitude?: number;
  longitude?: number;
}

/**
 * Normalized seller profile summary.
 */
export interface NormalizedSeller {
  id: string;
  name: string;
  isBusiness: boolean;
  isOnline?: boolean;
  companyName?: string;
  memberSince?: string;
  lastSeen?: string;
  avatarUrl?: string;
  rating?: number;
  reviewCount?: number;
  profileUrl?: string;
}

/**
 * Normalized key-value technical attribute of a listing.
 */
export interface NormalizedParameter {
  key: string;
  name: string;
  value: string;
  normalizedValue?: string | number;
}

/**
 * Available contact and transaction channels enabled on a listing.
 */
export interface NormalizedContactOptions {
  chat: boolean;
  phone: boolean;
  negotiation: boolean;
  courier: boolean;
  buyNow?: boolean;
  buyerProtection?: boolean;
}

/**
 * Delivery option parsed from an offer details page.
 */
export interface NormalizedDeliveryOption {
  name: string;
  pricePln: number | null;
  smartPricePln?: number | null;
  displayPrice: string;
}

/**
 * Compact normalized listing summary returned in search, seller, similar, and favorite results.
 */
export interface NormalizedListingSummary<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  id: string;
  slug?: string;
  title: string;
  url: string;
  domain: TDomain;
  price: NormalizedPrice;
  location: NormalizedLocation;
  createdAt: string;
  refreshedAt?: string;
  thumbnailUrl?: string;
  photosCount: number;
  isPromoted: boolean;
  isSponsoredSlot?: boolean;
  isBusiness: boolean;
  deliveryAvailable: boolean;
  smartEligible?: boolean;
  condition?: ItemCondition;
  seller?: NormalizedSeller;
  offerType?: OfferType;
  biddersCount?: number;
  bidsCount?: number;
  endingAt?: string;
  endingInSeconds?: number;
}

/**
 * Live or SSR bidding status for an Allegro Lokalnie auction (`licytacja`).
 */
export interface NormalizedBiddingStatus<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  domain: TDomain;
  offerId: string;
  slug?: string;
  url?: string;
  source: 'authenticated_api' | 'anonymous_ssr';
  currentPriceCents: number;
  currentPricePln: number;
  minimalNextBidCents: number;
  minimalNextBidPln: number;
  bidsCount?: number;
  biddersCount?: number;
  endDatetime: string;
  remainingSeconds: number;
  isEnded: boolean;
  isAvailable: boolean;
  sellerId?: string;
  leaderId?: string | null;
  currentUserHighestBidCents?: number | null;
  isParticipating?: boolean;
  isWinning?: boolean | null;
}

/**
 * Full listing details returned by `get_listing_details` and `search_listings` (`include_details: true`).
 */
export interface NormalizedListingDetails<TDomain extends string = LokalnieDomain>
  extends NormalizedListingSummary<TDomain> {
  description: string;
  photos: string[];
  parameters: NormalizedParameter[];
  categoryId?: number | string;
  categoryPath?: string[];
  status?: string;
  validToTime?: string;
  contactOptions?: NormalizedContactOptions;
  deliveryOptions?: NormalizedDeliveryOption[];
  bidding?: NormalizedBiddingStatus<TDomain>;
}

/**
 * Scope describing whether `totalCount` reflects raw upstream totals, an exact
 * post-filter count across all upstream pages, or a filtered count over the fetched window.
 */
export type TotalCountScope = 'upstream' | 'filtered_exact' | 'filtered_window';

/**
 * Per-query status and coverage breakdown emitted for batched `queries[]` searches.
 */
export interface BatchQueryBreakdown {
  query: string;
  status: 'ok' | 'waf_blocked' | 'skipped';
  upstreamTotalCount?: number;
  matchedCount: number;
  returnedCount: number;
}

/**
 * Paginated search result envelope returned by `searchListings` and `getSellerListings`.
 */
export interface NormalizedSearchResult<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  domain: TDomain;
  query?: string;
  totalCount: number;
  upstreamTotalCount?: number;
  totalCountScope?: TotalCountScope;
  returnedCount: number;
  offset: number;
  limit: number;
  resolvedCategoryId?: number | string;
  resolvedCityId?: number | string;
  resolvedRegionId?: number | string;
  priceFilter?: ConvertedPriceFilter;
  partial?: boolean;
  completedQueries?: string[];
  failedQuery?: string;
  skippedQueries?: string[];
  wafError?: Record<string, unknown>;
  queryBreakdown?: BatchQueryBreakdown[];
  listings: Array<NormalizedListingSummary<TDomain> | NormalizedListingDetails<TDomain>>;
}

/**
 * Ultra-compact listing summary returned by `search_listings_basic`.
 */
export interface BasicListingSummary<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  domain: TDomain;
  id: string;
  title: string;
  price: string;
  amount: number | null;
  currency: string;
  convertedAmount?: number | null;
  targetCurrency?: string;
  isConverted?: boolean;
  location: string;
  createdAt: string;
  url: string;
  offerType?: OfferType;
  biddersCount?: number;
  endingAt?: string;
  endingInSeconds?: number;
}

/**
 * Token-efficient search result envelope returned by `search_listings_basic`.
 */
export interface BasicSearchResult<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  domain: TDomain;
  query?: string;
  totalCount: number;
  upstreamTotalCount?: number;
  totalCountScope?: TotalCountScope;
  returnedCount: number;
  partial?: boolean;
  completedQueries?: string[];
  failedQuery?: string;
  skippedQueries?: string[];
  wafError?: Record<string, unknown>;
  queryBreakdown?: BatchQueryBreakdown[];
  listings: BasicListingSummary<TDomain>[];
}

/**
 * Input parameters for guarded `place_bid` execution.
 */
export interface PlaceBidParams {
  listingId: string;
  domain?: LokalnieDomain;
  bidAmountPln?: number;
  maxPriceLimitPln: number;
  skipIfWinning?: boolean;
  dryRun?: boolean;
  idempotencyKey?: string;
}

/**
 * Structured result returned by `place_bid`.
 */
export interface PlaceBidResult<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  domain: TDomain;
  offerId: string;
  dryRun: boolean;
  placed: boolean;
  deduplicated?: boolean;
  skippedReason?: string;
  bidAmountCents: number;
  bidAmountPln: number;
  maxPriceLimitCents: number;
  currentPriceCents: number;
  minimalNextBidCents: number;
  biddingStatus: NormalizedBiddingStatus<TDomain>;
}

/**
 * Single observed/favorited listing entry from `/konto/oferty/obserwowane`.
 */
export interface NormalizedFavoriteItem<TDomain extends string = LokalnieDomain> {
  adId: string;
  observedAt?: string;
  listing?: NormalizedListingSummary<TDomain>;
}

/**
 * Envelope returned by `list_favorites`.
 */
export interface NormalizedFavoritesResult<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  domain: TDomain;
  totalCount: number;
  favorites: NormalizedFavoriteItem<TDomain>[];
}

/**
 * Saved search subscription entry from `/konto/wyszukiwania/obserwowane`.
 */
export interface NormalizedSavedSearch {
  id: string;
  title?: string;
  url?: string;
  queryParams?: Record<string, unknown> | string;
  createdAt?: string;
  notificationsEnabled?: boolean;
}

/**
 * Active or won bid entry from `/konto/oferty/licytuje` or `/konto/oferty/kupione`.
 */
export interface NormalizedMyBidItem<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  domain: TDomain;
  offerId: string;
  title: string;
  url: string;
  status: 'active' | 'winning' | 'outbid' | 'won' | 'ended';
  pricePln: number | null;
  currency: string;
  endingAt?: string;
  transactionId?: string;
}

/**
 * Autocomplete city suggestion from `/mobile_api` (`citiesSuggestions`).
 */
export interface LocationSuggestion {
  name: string;
  slug: string;
  state: string;
  county: string;
}

/**
 * Autocomplete search/category suggestion from `/mobile_api` (`searchSuggestions`).
 */
export interface CategorySearchSuggestion {
  phrase: string;
  category: {
    id: string;
    name: string;
    urlPath: string;
  } | null;
}

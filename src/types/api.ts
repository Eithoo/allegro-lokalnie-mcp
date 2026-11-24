/**
 * @fileoverview Raw upstream wire schemas verified empirically in Milestone 0
 * for `allegrolokalnie.pl` SSR JSON islands, REST endpoints, and `/mobile_api` GraphQL.
 */

/**
 * Verified `snake_case` pagination JSON embedded in `data-mlc-listing-navigation`
 * or `data-mlc-listing-bottom-pagination`.
 */
export interface RawListingNavigation {
  page: number;
  pages_count: number;
  has_next_page: boolean;
  has_previous_page: boolean;
  next_page_url?: string | null;
  previous_page_url?: string | null;
  tooltip?: {
    text?: string;
    documentation_url?: string | null;
  } | null;
}

/**
 * Embedded `<html data-config="...">` JSON object.
 * Note: anonymous visits emit `current_user: {}` (empty object) and `user_token: null`.
 */
export interface RawDataConfig {
  current_user?: {
    id?: string;
    email?: string;
    resource_type?: string;
    allegro_id?: number;
    b2c?: boolean;
    phone?: string;
    smart_summary?: Record<string, unknown>;
    no_offer_user?: boolean;
    no_transaction_user?: boolean;
  } | null;
  user_token?: string | null;
  socket_host?: string;
  cmuid?: string;
  request_id?: string;
}

/**
 * Embedded `data-offer-analytics` JSON on `/oferta/<slug>`.
 */
export interface RawOfferAnalytics {
  offerId?: string;
  offer_type?: 'buy_now' | 'bidding' | 'classified' | string;
  categories?: string[];
  root_category?: string;
  category_type?: string;
  is_moto?: boolean;
  prices?: {
    offer_id?: string;
    price_cents?: number;
    initial_price_cents?: number;
    price_reduction_percentage?: number;
    'reduced_price?'?: boolean;
  };
  offerBadges?: Array<{ title?: string; badge_type?: string; tooltip?: string | null }>;
  sellerBadges?: Array<{ title?: string; badge_type?: string; tooltip?: string | null }>;
  has_other_seller_offers_section?: boolean;
}

/**
 * Embedded `data-photo-carousel` JSON on `/oferta/<slug>`.
 */
export interface RawPhotoCarousel {
  offerTitle?: string;
  items?: Array<{
    original?: string;
    normal?: string;
    thumb512?: string;
    thumb?: string;
  }>;
}

/**
 * Embedded `data-mlc-seller-details` JSON on `/oferta/<slug>`.
 */
export interface RawSellerDetails {
  location?: {
    city?: string;
    state?: string;
  };
  seller?: {
    id?: string;
    name?: string;
    type?: string;
    ageString?: string;
    lastSeen?: string;
  };
  offer?: {
    id?: string;
    email?: string | null;
    obfuscatedEmail?: string | null;
    phoneNumber?: string | null;
    obfuscatedPhoneNumber?: string | null;
    type?: string;
    isAvailable?: boolean;
    isMyOffer?: boolean;
    isBuyNowRequestAvailable?: boolean;
    isReservationRequestAvailable?: boolean;
    advertSource?: string | null;
    sellerBadges?: Array<{ title?: string; badge_type?: string; tooltip?: string | null }>;
  };
  conversationPath?: string;
  buyNowRequestPath?: string;
  requestReservationPath?: string;
}

/**
 * Embedded `data-mlc-show-offer-similar-offers-carousel` JSON on `/oferta/<slug>`.
 */
export interface RawSimilarCarouselParams {
  offer_id: string;
  category_id: string;
  category_tree: string;
}

/**
 * Embedded `data-seller-other-offers-carousel` JSON on `/oferta/<slug>`.
 */
export interface RawSellerOtherOffersCarousel {
  sellerUrl?: string;
  offers?: Array<Record<string, unknown>>;
}

/**
 * Embedded `data-offer-bidding` JSON rendered on authenticated `GET /oferta/<slug>`.
 */
export interface RawOfferBiddingIsland {
  settled?: unknown;
  offerId: string;
  badges?: Array<{ title?: string; badge_type?: string; tooltip?: string | null }>;
  endingAt?: string;
  biddersCount?: number;
  bidsCount?: number;
  isAvailable?: boolean;
  isCurrentUserTheSeller?: boolean;
  priceCents?: number;
  confirmationType?: string | null;
  isOfferSmart?: boolean;
  sellerPaymentMethodUpdating?: boolean;
  transactionId?: string | null;
}

/**
 * Verified authenticated `GET /api/offers/biddings/{offerId}` JSON response.
 */
export interface RawBiddingApiResponse {
  offer_id: string;
  seller_id: string;
  leader_id: string | null;
  current_price_cents: number;
  end_datetime: string;
  current_user_highest_bid_cents: number | null;
  is_participating: boolean;
}

/**
 * Verified `POST /api/additionaldata/offers` array item.
 */
export interface RawAdditionalDataItem {
  item_type?: string;
  item_id?: string;
  item_brand?: string | null;
  item_category?: string;
  item_category_path?: string;
  item_name?: string;
  item_price?: string;
  item_quantity?: number;
  item_root_category?: string;
  item_variant?: string;
}

/**
 * Verified `GET /api/similar_offers` item.
 */
export interface RawSimilarOfferItem {
  id: string;
  type: 'buy_now' | 'bidding' | 'classified' | string;
  title: string;
  slug: string;
  city?: string;
  price_cents: number;
  condition?: string;
  photo_url?: string;
  seller_name?: string;
  bidders_count?: number | null;
  price_negotiable?: boolean;
  ending_at?: string | null;
  smart?: boolean;
  prices?: {
    price_cents?: number;
    initial_price_cents?: number;
    price_reduction_percentage?: number;
    'reduced_price?'?: boolean;
  };
  offer_url?: string;
  followed_by_current_user?: boolean;
  analytics?: {
    created_at?: string;
    seller_id?: string;
  };
}

/**
 * Verified `GET /api/similar_offers` response envelope.
 */
export interface RawSimilarOffersResponse {
  offers: RawSimilarOfferItem[];
  similar_offers_listing_url?: string;
}

/**
 * Public GraphQL `citiesSuggestions` response.
 */
export interface RawGraphqlCitiesResponse {
  data?: {
    listingCitiesSuggestions?: Array<{
      name: string;
      slug: string;
      state: string;
      county: string;
    }>;
  };
  errors?: Array<{ message: string }>;
}

/**
 * Public GraphQL `searchSuggestions` response.
 */
export interface RawGraphqlSearchResponse {
  data?: {
    listingSearchSuggestions?: Array<{
      phrase: string;
      category: {
        id: string;
        name: string;
        urlPath: string;
      } | null;
    }>;
  };
  errors?: Array<{ message: string }>;
}

/**
 * Public GraphQL `CompanyDetails` response.
 */
export interface RawCompanyInfoResponse {
  data?: {
    userCompanyInfo?: {
      address?: string;
      city?: string;
      krs?: string;
      logoUrl?: string;
      name?: string;
      nip?: string;
      regon?: string;
      zipCode?: string;
    } | null;
  };
  errors?: Array<{ message: string }>;
}

/**
 * Public GraphQL `EUContactInfo` response.
 */
export interface RawEuContactInfoResponse {
  data?: {
    euContactInfo?: {
      address?: string;
      city?: string;
      email?: string;
      name?: string;
      phoneNumber?: string;
      zipCode?: string;
    } | null;
  };
  errors?: Array<{ message: string }>;
}

/**
 * Embedded `data-followed-items` JSON on `/konto/oferty/obserwowane`.
 */
export interface RawFollowedItemsOffers {
  offers?: Array<{
    active?: boolean;
    id: string;
    type?: string;
    title: string;
    location?: { city?: string; state?: string } | string;
    image?: { url?: string };
    url?: string;
    smart?: boolean;
    prices?: {
      current_price_cents?: number;
      price_cents?: number;
      initial_price_cents?: number;
      price_reduction_percentage?: number;
      reduced_price?: boolean;
      'reduced_price?'?: boolean;
      negotiable?: boolean;
    };
    bidding_stats?: {
      bidders_count?: number;
      bids_count?: number;
      end_datetime?: string;
      ending_at?: string;
    } | null;
    following?: boolean;
  }>;
}

/**
 * Embedded `data-followed-items` JSON on `/konto/wyszukiwania/obserwowane`.
 */
export interface RawFollowedItemsSearches {
  searches?: Array<{
    id: string;
    title?: string;
    name?: string;
    url?: string;
    created_at?: string;
    notifications_enabled?: boolean;
    [key: string]: unknown;
  }>;
}

/**
 * Embedded `data-my-account-bought` JSON on `/konto/oferty/kupione`.
 */
export interface RawBoughtTransactions {
  transactions?: Array<{
    transaction_id: string;
    seller_id?: string;
    inserted_at?: string;
    total_price_cents?: number;
    settled?: boolean;
    finalized?: boolean;
    revoked?: boolean;
    payment_status?: string;
    items?: Array<{
      id?: string;
      offer_id?: string;
      title?: string;
      slug?: string;
      url?: string;
      price_cents?: number;
    }>;
  }>;
}

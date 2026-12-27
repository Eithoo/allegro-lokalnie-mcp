/**
 * @fileoverview node-html-parser-based Phoenix SSR HTML parser for Allegro Lokalnie
 * single offer pages (`/oferta/<slug>`), extracting JSON islands, anonymous
 * SSR bidding fallback state, seller metadata, parameters, and delivery options.
 */

import { parse, type HTMLElement } from 'node-html-parser';
import { DEFAULT_DOMAIN, type LokalnieDomain } from '../config/domains.js';
import type {
  RawOfferAnalytics,
  RawOfferBiddingIsland,
  RawPhotoCarousel,
  RawSellerDetails,
  RawSellerOtherOffersCarousel,
  RawSimilarCarouselParams,
} from '../types/api.js';
import type {
  NormalizedBiddingStatus,
  NormalizedDeliveryOption,
  NormalizedListingDetails,
  NormalizedParameter,
  NormalizedPrice,
  NormalizedSeller,
  OfferType,
} from '../types/domain.js';
import {
  cleanText,
  computeAuctionTiming,
  computeMinimalNextBidCents,
  extractDomainFromUrl,
  foldDiacritics,
  formatPlnDisplay,
  groszeToPln,
  normalizeItemCondition,
  normalizeSellerHandle,
  parseListingIdOrUrl,
  parsePolishBidderCounts,
  parsePolishPricePln,
  safeParseJson,
  stripHtml,
} from '../utils/formatters.js';

/**
 * Complete parsed output from an offer detail page.
 */
export interface ParsedOfferPage<TDomain extends string = LokalnieDomain> {
  details: NormalizedListingDetails<TDomain>;
  similarCarouselParams?: RawSimilarCarouselParams;
  sellerCarouselHandle?: string;
  rawBiddingIsland?: RawOfferBiddingIsland;
  rawAnalytics?: RawOfferAnalytics;
  followedByCurrentUser?: boolean;
}

function normalizeOfferType(rawType: string | undefined): OfferType | undefined {
  if (!rawType) {
    return undefined;
  }
  const lowered = rawType.trim().toLowerCase();
  if (lowered === 'bidding' || lowered.includes('licytacj')) {
    return 'bidding';
  }
  if (lowered === 'buy_now' || lowered.includes('kup teraz')) {
    return 'buy_now';
  }
  if (lowered === 'classified' || lowered.includes('ogłoszeni') || lowered.includes('ogloszeni')) {
    return 'classified';
  }
  return undefined;
}

function extractDescriptionText(root: HTMLElement): string {
  const descEl = root.querySelector('.mlc-offer__description');
  if (!descEl) {
    return '';
  }
  const html = descEl.innerHTML;
  if (!html) {
    return cleanText(descEl.text);
  }
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n');
  return stripHtml(withBreaks).replace(/\n{3,}/g, '\n\n').trim();
}

function extractParameters(root: HTMLElement): NormalizedParameter[] {
  const params: NormalizedParameter[] = [];
  const seen = new Set<string>();

  for (const row of root.querySelectorAll('tr[data-mlc-param]')) {
    const name = cleanText(
      row.querySelector('td[itemprop="name"], .mlc-params__parameter-name')?.text
    );
    const value = cleanText(
      row.querySelector('td[itemprop="value"], .mlc-params__parameter-value')?.text
    );
    if (!name || !value) {
      continue;
    }
    const key = foldDiacritics(name).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    params.push({ key, name, value });
  }

  return params;
}

function extractDeliveryOptions(root: HTMLElement): NormalizedDeliveryOption[] {
  const options: NormalizedDeliveryOption[] = [];
  for (const row of root.querySelectorAll('.mlc-delivery-options__row')) {
    const name = cleanText(row.querySelector('.mlc-delivery-options__name')?.text);
    if (!name) {
      continue;
    }
    const rawPriceText = cleanText(row.querySelector('.mlc-delivery-options__price')?.text);
    const rawSmartText = cleanText(row.querySelector('.mlc-delivery-options__smart-price')?.text);
    const pricePln = parsePolishPricePln(rawPriceText);
    const smartPricePln = parsePolishPricePln(rawSmartText);
    options.push({
      name,
      pricePln,
      ...(smartPricePln !== null ? { smartPricePln } : {}),
      displayPrice: pricePln !== null ? formatPlnDisplay(pricePln) : rawPriceText || 'Darmowa',
    });
  }
  return options;
}

function extractCategories(root: HTMLElement): {
  categoryPath: string[];
  categoryId?: string;
} {
  const pathNames: string[] = [];
  let categoryId: string | undefined;

  for (const el of root.querySelectorAll('.mlc-breadcrumbs a, [class*="breadcrumb"] a')) {
    const text = cleanText(el.text);
    const href = el.getAttribute('href')?.trim() ?? '';
    if (!text || href === '/' || text.toLowerCase() === 'allegro lokalnie') {
      continue;
    }
    pathNames.push(text);
    const idMatch = href.match(/-(\d+)(?:[/?#]|$)/);
    if (idMatch?.[1]) {
      categoryId = idMatch[1];
    }
  }

  return { categoryPath: pathNames, categoryId };
}

function resolveSellerInfo(
  sellerDetails: RawSellerDetails | undefined,
  analytics: RawOfferAnalytics | undefined,
  sellerCarousel: RawSellerOtherOffersCarousel | undefined,
  domain: string
): { seller?: NormalizedSeller; isBusiness: boolean; sellerHandle?: string } {
  const rawSeller = sellerDetails?.seller;
  const badgeSources = [
    ...(analytics?.sellerBadges ?? []),
    ...(sellerDetails?.offer?.sellerBadges ?? []),
  ];
  const isBusiness =
    rawSeller?.type === 'business' ||
    rawSeller?.type === 'b2c' ||
    badgeSources.some((b) => {
      const t = (b.badge_type ?? b.title ?? '').toLowerCase();
      return t.includes('b2c') || t.includes('firma');
    });

  let sellerHandle: string | undefined;
  if (sellerCarousel?.sellerUrl) {
    const match = sellerCarousel.sellerUrl.match(/\/uzytkownik\/([^/?#]+)/i);
    if (match?.[1]) {
      try {
        sellerHandle = normalizeSellerHandle(match[1]);
      } catch {
        // Ignore malformed handle
      }
    }
  }
  if (!sellerHandle && rawSeller?.name) {
    const parenMatch = rawSeller.name.match(/\(([^()\s]+)\)\s*$/);
    if (parenMatch?.[1]) {
      sellerHandle = parenMatch[1];
    } else if (/^Client[:%]/i.test(rawSeller.name.trim())) {
      try {
        sellerHandle = normalizeSellerHandle(rawSeller.name.trim());
      } catch {
        // Ignore
      }
    }
  }

  if (!rawSeller) {
    return { isBusiness, sellerHandle };
  }

  const profileSlug = sellerHandle ?? rawSeller.id;
  const profileUrl = profileSlug
    ? `https://${domain}/uzytkownik/${encodeURIComponent(profileSlug)}`
    : undefined;

  return {
    isBusiness,
    sellerHandle,
    seller: {
      id: rawSeller.id ?? sellerHandle ?? '',
      name: rawSeller.name ?? sellerHandle ?? 'Sprzedający',
      isBusiness,
      ...(rawSeller.ageString ? { memberSince: rawSeller.ageString } : {}),
      ...(rawSeller.lastSeen ? { lastSeen: rawSeller.lastSeen } : {}),
      ...(profileUrl ? { profileUrl } : {}),
    },
  };
}

function buildSsrBiddingStatus<TDomain extends string>(
  root: HTMLElement,
  options: {
    domain: TDomain;
    offerId: string;
    slug?: string;
    url: string;
    currentPricePln: number | null;
    analytics?: RawOfferAnalytics;
    biddingIsland?: RawOfferBiddingIsland;
    sellerDetails?: RawSellerDetails;
  }
): NormalizedBiddingStatus<TDomain> | undefined {
  const { domain, offerId, slug, url, currentPricePln, analytics, biddingIsland, sellerDetails } =
    options;

  const endDatetime =
    biddingIsland?.endingAt ??
    (root
      .querySelector('.ml-icon-asset--timer-line')
      ?.closest('div')
      ?.querySelector('time[datetime]')
      ?.getAttribute('datetime') ||
      root.querySelector('time[datetime]')?.getAttribute('datetime'));

  if (!endDatetime) {
    return undefined;
  }

  const priceCents =
    biddingIsland?.priceCents ??
    analytics?.prices?.price_cents ??
    (currentPricePln !== null && Number.isFinite(currentPricePln) && currentPricePln > 0
      ? Math.round(currentPricePln * 100)
      : 0);

  let biddersCount = biddingIsland?.biddersCount;
  let bidsCount = biddingIsland?.bidsCount;

  if (biddersCount === undefined || bidsCount === undefined) {
    const auctionText = cleanText(
      root.querySelector('.ml-icon-asset--auction-line')?.closest('.ml-f-a-center')?.text
    );
    const parsedCounts = parsePolishBidderCounts(auctionText);
    biddersCount = biddersCount ?? parsedCounts.biddersCount;
    bidsCount = bidsCount ?? parsedCounts.bidsCount;
  }

  // If bidder/bid counts could not be parsed (both undefined), default safer to +100 grosze increment.
  const hasExistingBids =
    bidsCount === undefined && biddersCount === undefined
      ? true
      : (bidsCount ?? 0) > 0 || (biddersCount ?? 0) > 0;
  const minimalNextBidCents = computeMinimalNextBidCents(priceCents, hasExistingBids);
  const timing = computeAuctionTiming(endDatetime);
  const isAvailable =
    biddingIsland?.isAvailable ?? sellerDetails?.offer?.isAvailable ?? !timing.isEnded;

  return {
    platform: 'allegro_lokalnie',
    domain,
    offerId,
    ...(slug ? { slug } : {}),
    url,
    source: 'anonymous_ssr',
    currentPriceCents: priceCents,
    currentPricePln: groszeToPln(priceCents),
    minimalNextBidCents,
    minimalNextBidPln: groszeToPln(minimalNextBidCents),
    ...(bidsCount !== undefined ? { bidsCount } : {}),
    ...(biddersCount !== undefined ? { biddersCount } : {}),
    endDatetime,
    remainingSeconds: timing.remainingSeconds,
    isEnded: timing.isEnded,
    isAvailable: Boolean(isAvailable),
    ...(sellerDetails?.seller?.id ? { sellerId: sellerDetails.seller.id } : {}),
  };
}

/**
 * Parses an Allegro Lokalnie `/oferta/<slug>` HTML document into a complete
 * `NormalizedListingDetails` model plus embedded JSON islands for downstream services.
 */
export function parseOfferPageHtml<TDomain extends string = LokalnieDomain>(
  html: string,
  sourceUrlOrDomain?: string
): ParsedOfferPage<TDomain> {
  const root = parse(html);

  const canonicalHref = root.querySelector('link[rel="canonical"]')?.getAttribute('href')?.trim();
  const domain = ((sourceUrlOrDomain &&
    !sourceUrlOrDomain.includes('/') &&
    extractDomainFromUrl(`https://${sourceUrlOrDomain}`)) ||
    (canonicalHref && extractDomainFromUrl(canonicalHref)) ||
    (sourceUrlOrDomain && extractDomainFromUrl(sourceUrlOrDomain)) ||
    DEFAULT_DOMAIN) as TDomain;

  const fallbackUrl =
    sourceUrlOrDomain && /^https?:\/\//i.test(sourceUrlOrDomain)
      ? sourceUrlOrDomain
      : `https://${domain}/`;
  let url = fallbackUrl;
  if (canonicalHref) {
    try {
      url = new URL(canonicalHref, `https://${domain}`).toString();
    } catch {
      url = fallbackUrl;
    }
  }

  let slug: string | undefined;
  try {
    const ident = parseListingIdOrUrl(url);
    slug = ident.slug;
  } catch {
    // Non-canonical fallback
  }

  const analytics = safeParseJson<RawOfferAnalytics>(
    root.querySelector('[data-offer-analytics]')?.getAttribute('data-offer-analytics')
  );
  const photoCarousel = safeParseJson<RawPhotoCarousel>(
    root.querySelector('[data-photo-carousel]')?.getAttribute('data-photo-carousel')
  );
  const sellerDetails = safeParseJson<RawSellerDetails>(
    root.querySelector('[data-mlc-seller-details]')?.getAttribute('data-mlc-seller-details')
  );
  const rawBiddingIsland = safeParseJson<RawOfferBiddingIsland>(
    root.querySelector('[data-offer-bidding]')?.getAttribute('data-offer-bidding')
  );
  const similarCarouselParams = safeParseJson<RawSimilarCarouselParams>(
    root
      .querySelector('[data-mlc-show-offer-similar-offers-carousel]')
      ?.getAttribute('data-mlc-show-offer-similar-offers-carousel')
  );
  const sellerCarousel = safeParseJson<RawSellerOtherOffersCarousel>(
    root
      .querySelector('[data-seller-other-offers-carousel]')
      ?.getAttribute('data-seller-other-offers-carousel')
  );
  const followCtrl = safeParseJson<{ offerId?: string; initialValue?: boolean }>(
    root
      .querySelector('[data-mlc-follow-button-controller]')
      ?.getAttribute('data-mlc-follow-button-controller')
  );

  const id =
    analytics?.offerId ??
    rawBiddingIsland?.offerId ??
    followCtrl?.offerId ??
    sellerDetails?.offer?.id ??
    slug ??
    '';

  const title = cleanText(root.querySelector('h1')?.text) || cleanText(photoCarousel?.offerTitle);
  const offerType = normalizeOfferType(analytics?.offer_type ?? sellerDetails?.offer?.type);

  const photos: string[] = [];
  const seenPhotos = new Set<string>();
  for (const item of photoCarousel?.items ?? []) {
    const candidate = item.original ?? item.normal ?? item.thumb512 ?? item.thumb;
    if (candidate && !seenPhotos.has(candidate)) {
      seenPhotos.add(candidate);
      photos.push(candidate);
    }
  }

  const priceCents = rawBiddingIsland?.priceCents ?? analytics?.prices?.price_cents;
  const domPrice = parsePolishPricePln(cleanText(root.querySelector('.ml-offer-price')?.text));
  const priceAmount =
    typeof priceCents === 'number' && Number.isFinite(priceCents)
      ? groszeToPln(priceCents)
      : domPrice;

  const prevCents = analytics?.prices?.initial_price_cents;
  const previousAmount =
    typeof prevCents === 'number' &&
    Number.isFinite(prevCents) &&
    (analytics?.prices?.['reduced_price?'] || prevCents !== priceCents)
      ? groszeToPln(prevCents)
      : undefined;

  const negotiable =
    root.querySelector('.ml-negotiation-etiquette') !== null ||
    Boolean(sellerDetails?.offer?.isBuyNowRequestAvailable);

  const price: NormalizedPrice = {
    amount: priceAmount,
    ...(previousAmount !== undefined ? { previousAmount } : {}),
    currency: 'PLN',
    display: formatPlnDisplay(priceAmount),
    negotiable,
    free: priceAmount === 0 && offerType !== 'bidding',
    exchange: false,
  };

  const city = sellerDetails?.location?.city?.trim() || undefined;
  const region = sellerDetails?.location?.state?.trim() || undefined;
  const fullLocation = [city, region].filter(Boolean).join(', ');

  const { seller, isBusiness, sellerHandle } = resolveSellerInfo(
    sellerDetails,
    analytics,
    sellerCarousel,
    domain
  );

  const parameters = extractParameters(root);
  const stanParam = parameters.find((p) => foldDiacritics(p.name) === 'stan');
  const condition = stanParam ? normalizeItemCondition(stanParam.value) : undefined;
  const deliveryOptions = extractDeliveryOptions(root);
  const smartEligible =
    Boolean(rawBiddingIsland?.isOfferSmart) ||
    root.querySelector('.mlc-smart-icon') !== null ||
    deliveryOptions.some((d) => d.smartPricePln !== undefined);
  const deliveryAvailable = smartEligible || deliveryOptions.length > 0 || offerType !== 'classified';

  const { categoryPath, categoryId: breadcrumbCatId } = extractCategories(root);
  const categoryId = breadcrumbCatId ?? analytics?.categories?.at(-1);

  const bidding =
    offerType === 'bidding'
      ? buildSsrBiddingStatus(root, {
          domain,
          offerId: id,
          slug,
          url,
          currentPricePln: priceAmount,
          analytics,
          biddingIsland: rawBiddingIsland,
          sellerDetails,
        })
      : undefined;

  const isAvailable =
    rawBiddingIsland?.isAvailable ?? sellerDetails?.offer?.isAvailable ?? true;

  const details: NormalizedListingDetails<TDomain> = {
    platform: 'allegro_lokalnie',
    id,
    ...(slug ? { slug } : {}),
    title,
    url,
    domain,
    price,
    location: {
      ...(city ? { city } : {}),
      ...(region ? { region } : {}),
      fullLocation,
    },
    createdAt: '',
    ...(photos[0] ? { thumbnailUrl: photos[0] } : {}),
    photosCount: photos.length,
    isPromoted: false,
    isBusiness,
    deliveryAvailable,
    ...(smartEligible ? { smartEligible } : {}),
    ...(condition ? { condition } : {}),
    ...(seller ? { seller } : {}),
    ...(offerType ? { offerType } : {}),
    ...(bidding?.biddersCount !== undefined ? { biddersCount: bidding.biddersCount } : {}),
    ...(bidding?.bidsCount !== undefined ? { bidsCount: bidding.bidsCount } : {}),
    ...(bidding?.endDatetime ? { endingAt: bidding.endDatetime } : {}),
    ...(bidding?.remainingSeconds !== undefined
      ? { endingInSeconds: bidding.remainingSeconds }
      : {}),
    description: extractDescriptionText(root),
    photos,
    parameters,
    ...(categoryId ? { categoryId } : {}),
    ...(categoryPath.length > 0 ? { categoryPath } : {}),
    status: isAvailable ? 'active' : 'ended',
    ...(bidding?.endDatetime ? { validToTime: bidding.endDatetime } : {}),
    contactOptions: {
      chat: Boolean(sellerDetails?.conversationPath),
      phone: Boolean(
        sellerDetails?.offer?.phoneNumber || sellerDetails?.offer?.obfuscatedPhoneNumber
      ),
      negotiation: negotiable,
      courier: deliveryOptions.length > 0,
      buyNow: offerType === 'buy_now',
      buyerProtection: offerType !== 'classified',
    },
    ...(deliveryOptions.length > 0 ? { deliveryOptions } : {}),
    ...(bidding ? { bidding } : {}),
  };

  return {
    details,
    ...(similarCarouselParams ? { similarCarouselParams } : {}),
    ...(sellerHandle ? { sellerCarouselHandle: sellerHandle } : {}),
    ...(rawBiddingIsland ? { rawBiddingIsland } : {}),
    ...(analytics ? { rawAnalytics: analytics } : {}),
    ...(typeof followCtrl?.initialValue === 'boolean'
      ? { followedByCurrentUser: followCtrl.initialValue }
      : {}),
  };
}

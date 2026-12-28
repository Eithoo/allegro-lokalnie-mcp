/**
 * @fileoverview node-html-parser-based Phoenix SSR HTML parser for Allegro Lokalnie
 * search and user listing pages (`/oferty/...`, `/uzytkownik/<handle>`).
 */

import { parse, type HTMLElement } from 'node-html-parser';
import { DEFAULT_DOMAIN, type LokalnieDomain } from '../config/domains.js';
import type { RawListingNavigation } from '../types/api.js';
import type {
  ItemCondition,
  NormalizedListingSummary,
  NormalizedPrice,
  OfferType,
} from '../types/domain.js';
import {
  cleanText,
  computeAuctionTiming,
  formatPlnDisplay,
  groszeToPln,
  normalizeItemCondition,
  parsePolishBidderCounts,
  parsePolishPricePln,
  safeParseJson,
} from '../utils/formatters.js';

/**
 * Parsed search or seller listing page returned by {@link parseListingPageHtml}.
 */
export interface ParsedListingPage<TDomain extends string = LokalnieDomain> {
  listings: NormalizedListingSummary<TDomain>[];
  totalCount: number;
  navigation?: RawListingNavigation;
  title?: string;
}

interface LdItemMetadata {
  url: string;
  imageUrl?: string;
  category?: string;
  price?: number;
  currency?: string;
}

function extractNavigation(root: HTMLElement): RawListingNavigation | undefined {
  const topNav = safeParseJson<Partial<RawListingNavigation>>(
    root.querySelector('[data-mlc-listing-navigation]')?.getAttribute('data-mlc-listing-navigation')
  );
  const bottomNav = safeParseJson<Partial<RawListingNavigation>>(
    root
      .querySelector('[data-mlc-listing-bottom-pagination]')
      ?.getAttribute('data-mlc-listing-bottom-pagination')
  );

  if (!topNav && !bottomNav) {
    return undefined;
  }

  const page = bottomNav?.page ?? topNav?.page ?? 1;
  const hasNext = Boolean(bottomNav?.has_next_page ?? topNav?.has_next_page);
  const hasPrev = Boolean(bottomNav?.has_previous_page ?? topNav?.has_previous_page);

  let pagesCount = bottomNav?.pages_count ?? topNav?.pages_count;
  if (pagesCount === undefined) {
    // Bottom pagination links often expose the highest `?page=N` or active page fallback.
    let maxPage = page;
    for (const el of root.querySelectorAll(
      '[data-testid="pagination"] a, .ml-pagination a, [class*="pagination"] a'
    )) {
      const textNum = Number.parseInt(cleanText(el.text), 10);
      if (Number.isInteger(textNum) && textNum > maxPage) {
        maxPage = textNum;
      }
      const href = el.getAttribute('href');
      if (href) {
        const m = href.match(/[?&]page=(\d+)/);
        if (m?.[1]) {
          const hrefPage = Number.parseInt(m[1], 10);
          if (Number.isInteger(hrefPage) && hrefPage > maxPage) {
            maxPage = hrefPage;
          }
        }
      }
    }
    pagesCount = hasNext ? Math.max(maxPage, page + 1) : Math.max(maxPage, page);
  }

  return {
    page,
    pages_count: pagesCount,
    has_next_page: hasNext,
    has_previous_page: hasPrev,
    next_page_url: bottomNav?.next_page_url ?? topNav?.next_page_url ?? null,
    previous_page_url: bottomNav?.previous_page_url ?? topNav?.previous_page_url ?? null,
    tooltip: topNav?.tooltip ?? bottomNav?.tooltip ?? null,
  };
}

function extractLdItemMap(root: HTMLElement, domain: string): Map<string, LdItemMetadata> {
  const bySlug = new Map<string, LdItemMetadata>();
  for (const el of root.querySelectorAll('script[type="application/ld+json"]')) {
    const parsed = safeParseJson<Record<string, unknown>>(el.rawText);
    if (!parsed || parsed['@type'] !== 'ItemList' || !Array.isArray(parsed.itemListElement)) {
      continue;
    }

    for (const entry of parsed.itemListElement) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const item = (entry as { item?: Record<string, unknown> }).item;
      if (!item || typeof item !== 'object') {
        continue;
      }
      const rawUrl = typeof item.url === 'string' ? item.url : undefined;
      if (!rawUrl) {
        continue;
      }
      try {
        const parsedUrl = new URL(rawUrl, `https://${domain}`);
        const slug = parsedUrl.pathname.replace(/^\/oferta\//i, '').replace(/\/+$/, '');
        const imageObj =
          item.image && typeof item.image === 'object'
            ? (item.image as Record<string, unknown>)
            : undefined;
        const imageUrl =
          (typeof imageObj?.contentUrl === 'string' ? imageObj.contentUrl : undefined) ??
          (typeof imageObj?.url === 'string' ? imageObj.url : undefined) ??
          (typeof item.image === 'string' ? item.image : undefined);

        const offersObj =
          item.offers && typeof item.offers === 'object'
            ? (item.offers as Record<string, unknown>)
            : undefined;
        const rawPrice =
          typeof offersObj?.price === 'number'
            ? offersObj.price
            : typeof offersObj?.price === 'string'
              ? parsePolishPricePln(offersObj.price)
              : null;

        const meta: LdItemMetadata = {
          url: `${parsedUrl.origin}${parsedUrl.pathname}`,
          ...(imageUrl ? { imageUrl } : {}),
          ...(typeof item.category === 'string' ? { category: item.category } : {}),
          ...(rawPrice !== null && Number.isFinite(rawPrice) ? { price: rawPrice } : {}),
          ...(typeof offersObj?.priceCurrency === 'string'
            ? { currency: offersObj.priceCurrency }
            : {}),
        };
        bySlug.set(slug, meta);
      } catch {
        // Ignore malformed LD+JSON entry
      }
    }
  }
  return bySlug;
}

function extractTotalCount(root: HTMLElement, fallbackCount: number): number {
  const countNumText = cleanText(
    root.querySelector('.mlc-listing__offer-count__number')?.text
  ).replace(/\s+/g, '');
  if (/^\d+$/.test(countNumText)) {
    return Number.parseInt(countNumText, 10);
  }

  const fullCountText = cleanText(root.querySelector('.mlc-listing__offer-count')?.text);
  const match = fullCountText.match(/([\d\s]+)\s+ogłosze/i);
  if (match?.[1]) {
    const digits = match[1].replace(/\s+/g, '');
    if (/^\d+$/.test(digits)) {
      return Number.parseInt(digits, 10);
    }
  }

  return fallbackCount;
}

function resolveCardOfferType(card: HTMLElement): OfferType | undefined {
  const typeEl = card.querySelector('.mlc-itembox__offer-type');
  if (typeEl?.classList.contains('mlc-itembox__offer-type--bidding')) {
    return 'bidding';
  }
  if (typeEl?.classList.contains('mlc-itembox__offer-type--buy_now')) {
    return 'buy_now';
  }
  if (typeEl?.classList.contains('mlc-itembox__offer-type--classified')) {
    return 'classified';
  }

  const normalized = cleanText(typeEl?.text).toLowerCase();
  if (normalized.includes('licytacj')) {
    return 'bidding';
  }
  if (normalized.includes('kup teraz')) {
    return 'buy_now';
  }
  if (normalized.includes('ogłoszenie') || normalized.includes('ogloszenie')) {
    return 'classified';
  }

  if (card.querySelector('[data-mlc-itembox-bidding-remaining-time]') !== null) {
    return 'bidding';
  }
  return undefined;
}

function resolveCardCondition(card: HTMLElement): ItemCondition | undefined {
  for (const el of card.querySelectorAll('.mlc-itembox__params__param')) {
    const text = cleanText(el.text);
    const match = text.match(/^Stan:\s*(.+)$/i);
    if (match?.[1]) {
      return normalizeItemCondition(match[1]);
    }
  }
  return undefined;
}

/**
 * Parses an Allegro Lokalnie search results or seller profile HTML page into normalized
 * `NormalizedListingSummary` items, `totalCount`, and pagination metadata.
 */
export function parseListingPageHtml<TDomain extends string = LokalnieDomain>(
  html: string,
  domain: TDomain = DEFAULT_DOMAIN as TDomain
): ParsedListingPage<TDomain> {
  const root = parse(html);
  const navigation = extractNavigation(root);
  const ldMap = extractLdItemMap(root, domain);
  const headingTitle = cleanText(root.querySelector('h1')?.text) || undefined;

  const cards = root.querySelectorAll('article.mlc-itembox__container');
  const listings: NormalizedListingSummary<TDomain>[] = [];
  const origin = `https://${domain}`;

  for (let index = 0; index < cards.length; index++) {
    const card = cards[index]!;
    const link = card.querySelector('a.mlc-card[href]');
    const rawHref = link?.getAttribute('href')?.trim();
    if (!link || !rawHref) {
      continue;
    }

    let canonicalUrl: string;
    let slug: string | undefined;
    try {
      const resolved = new URL(rawHref, origin);
      const host = resolved.hostname.toLowerCase();
      const isAllowedHost =
        host === 'allegrolokalnie.pl' ||
        host.endsWith('.allegrolokalnie.pl') ||
        host === 'allegro.pl' ||
        host.endsWith('.allegro.pl');
      if (resolved.protocol !== 'https:' || !isAllowedHost) {
        continue;
      }
      canonicalUrl = `${resolved.origin}${resolved.pathname}`;
      const ofertaMatch = resolved.pathname.match(/^\/oferta\/([^/?#]+)/i);
      slug = ofertaMatch?.[1] || resolved.pathname.replace(/^\/+|\/+$/g, '') || undefined;
    } catch {
      continue;
    }

    const followData = safeParseJson<{ offerId?: string }>(
      card.querySelector('[data-mlc-follow-button-controller]')?.getAttribute('data-mlc-follow-button-controller')
    );
    const sponsorData = safeParseJson<{ offerId?: string }>(
      card.querySelector('[data-mlc-sponsor-modal-button]')?.getAttribute('data-mlc-sponsor-modal-button')
    );
    const experimentData = safeParseJson<{ lokalnie_offer_id?: string | null }>(
      link.getAttribute('data-experiment-analytics')
    );

    const id =
      link.getAttribute('data-card-analytics-click')?.trim() ||
      followData?.offerId?.trim() ||
      sponsorData?.offerId?.trim() ||
      experimentData?.lokalnie_offer_id?.trim() ||
      slug ||
      `card-${index + 1}`;

    const ldMeta = slug ? ldMap.get(slug) : undefined;
    const rawTitle =
      cleanText(card.querySelector('.mlc-itembox__title')?.text) ||
      cleanText(card.querySelector('.mlc-itembox__image img')?.getAttribute('alt'));
    if (!rawTitle) {
      continue;
    }

    const isSponsoredSlot = card.querySelector('.mlc-itembox__promoted-button') !== null;
    const isPromoted =
      isSponsoredSlot || card.querySelector('.mlc-itembox__title--promoting') !== null;

    const offerType = resolveCardOfferType(card);
    const rawPriceText = cleanText(card.querySelector('.mlc-itembox__price .ml-offer-price')?.text);
    let priceAmount = parsePolishPricePln(rawPriceText);
    if (priceAmount === null && ldMeta?.price !== undefined) {
      priceAmount = ldMeta.price;
    }
    const previousAmount = parsePolishPricePln(
      cleanText(card.querySelector('[data-testid="old-price-listing"]')?.text)
    );
    const negotiable = card.querySelector('.ml-negotiation-etiquette') !== null;

    const price: NormalizedPrice = {
      amount: priceAmount,
      ...(previousAmount !== null ? { previousAmount } : {}),
      currency: ldMeta?.currency ?? 'PLN',
      display: formatPlnDisplay(priceAmount, rawPriceText || 'Cena niedostępna'),
      negotiable,
      free: priceAmount === 0 && offerType !== 'bidding',
      exchange: false,
    };

    const locationText = cleanText(card.querySelector('.mlc-itembox__location')?.text);
    const smartEligible = card.querySelector('.mlc-smart-icon') !== null;
    const deliveryAvailable =
      smartEligible || offerType === 'buy_now' || offerType === 'bidding';

    let isBusiness = false;
    for (const badgeEl of card.querySelectorAll('.ml-badges__badge')) {
      const badgeText = cleanText(badgeEl.text).toLowerCase();
      if (badgeText.includes('firma') || badgeText.includes('przedsiębiorc')) {
        isBusiness = true;
      }
    }

    const imgSrc = card.querySelector('.mlc-itembox__image img')?.getAttribute('src')?.trim();
    const thumbnailUrl = imgSrc || ldMeta?.imageUrl;
    const condition = resolveCardCondition(card);

    let endingAt: string | undefined;
    let endingInSeconds: number | undefined;
    let biddersCount: number | undefined;
    let bidsCount: number | undefined;

    if (offerType === 'bidding') {
      const timerData = safeParseJson<{ endingAt?: string }>(
        card
          .querySelector('[data-mlc-itembox-bidding-remaining-time]')
          ?.getAttribute('data-mlc-itembox-bidding-remaining-time')
      );
      if (timerData?.endingAt) {
        endingAt = timerData.endingAt;
        endingInSeconds = computeAuctionTiming(timerData.endingAt).remainingSeconds;
      }
      const biddingPropsText = cleanText(
        card
          .querySelectorAll('.mlc-itembox__bidding-props')
          .map((el) => el.text)
          .join(' ')
      );
      const counts = parsePolishBidderCounts(biddingPropsText);
      biddersCount = counts.biddersCount;
      bidsCount = counts.bidsCount;
    }

    const summary: NormalizedListingSummary<TDomain> = {
      platform: 'allegro_lokalnie',
      id,
      ...(slug ? { slug } : {}),
      title: rawTitle,
      url: canonicalUrl,
      domain,
      price,
      location: {
        ...(locationText ? { city: locationText } : {}),
        fullLocation: locationText,
      },
      createdAt: '',
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      photosCount: thumbnailUrl ? 1 : 0,
      isPromoted,
      ...(isSponsoredSlot ? { isSponsoredSlot } : {}),
      isBusiness,
      deliveryAvailable,
      ...(smartEligible ? { smartEligible } : {}),
      ...(condition ? { condition } : {}),
      ...(offerType ? { offerType } : {}),
      ...(biddersCount !== undefined ? { biddersCount } : {}),
      ...(bidsCount !== undefined ? { bidsCount } : {}),
      ...(endingAt ? { endingAt } : {}),
      ...(endingInSeconds !== undefined ? { endingInSeconds } : {}),
    };

    listings.push(summary);
  }

  return {
    listings,
    totalCount: extractTotalCount(root, listings.length),
    ...(navigation ? { navigation } : {}),
    ...(headingTitle ? { title: headingTitle } : {}),
  };
}

/**
 * Normalizes a numeric price in grosze and returns PLN or `null`.
 */
export function priceFromCents(cents: number | undefined | null): number | null {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) {
    return null;
  }
  return groszeToPln(cents);
}

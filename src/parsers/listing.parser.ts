/**
 * @fileoverview Cheerio-based Phoenix SSR HTML parser for Allegro Lokalnie
 * search and user listing pages (`/oferty/...`, `/uzytkownik/<handle>`).
 */

import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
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

function extractNavigation($: cheerio.CheerioAPI): RawListingNavigation | undefined {
  const topNav = safeParseJson<Partial<RawListingNavigation>>(
    $('[data-mlc-listing-navigation]').first().attr('data-mlc-listing-navigation')
  );
  const bottomNav = safeParseJson<Partial<RawListingNavigation>>(
    $('[data-mlc-listing-bottom-pagination]').first().attr('data-mlc-listing-bottom-pagination')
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
    $('[data-testid="pagination"] a, .ml-pagination a, [class*="pagination"] a').each((_, el) => {
      const textNum = Number.parseInt(cleanText($(el).text()), 10);
      if (Number.isInteger(textNum) && textNum > maxPage) {
        maxPage = textNum;
      }
      const href = $(el).attr('href');
      if (href) {
        const m = href.match(/[?&]page=(\d+)/);
        if (m?.[1]) {
          const hrefPage = Number.parseInt(m[1], 10);
          if (Number.isInteger(hrefPage) && hrefPage > maxPage) {
            maxPage = hrefPage;
          }
        }
      }
    });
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

function extractLdItemMap($: cheerio.CheerioAPI, domain: string): Map<string, LdItemMetadata> {
  const bySlug = new Map<string, LdItemMetadata>();
  $('script[type="application/ld+json"]').each((_, el) => {
    const parsed = safeParseJson<Record<string, unknown>>($(el).text());
    if (!parsed || parsed['@type'] !== 'ItemList' || !Array.isArray(parsed.itemListElement)) {
      return;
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
  });
  return bySlug;
}

function extractTotalCount($: cheerio.CheerioAPI, fallbackCount: number): number {
  const countNumText = cleanText($('.mlc-listing__offer-count__number').first().text()).replace(
    /\s+/g,
    ''
  );
  if (/^\d+$/.test(countNumText)) {
    return Number.parseInt(countNumText, 10);
  }

  const fullCountText = cleanText($('.mlc-listing__offer-count').first().text());
  const match = fullCountText.match(/([\d\s]+)\s+ogłosze/i);
  if (match?.[1]) {
    const digits = match[1].replace(/\s+/g, '');
    if (/^\d+$/.test(digits)) {
      return Number.parseInt(digits, 10);
    }
  }

  return fallbackCount;
}

function resolveCardOfferType($card: cheerio.Cheerio<Element>): OfferType | undefined {
  const typeEl = $card.find('.mlc-itembox__offer-type').first();
  if (typeEl.hasClass('mlc-itembox__offer-type--bidding')) {
    return 'bidding';
  }
  if (typeEl.hasClass('mlc-itembox__offer-type--buy_now')) {
    return 'buy_now';
  }
  if (typeEl.hasClass('mlc-itembox__offer-type--classified')) {
    return 'classified';
  }

  const normalized = cleanText(typeEl.text()).toLowerCase();
  if (normalized.includes('licytacj')) {
    return 'bidding';
  }
  if (normalized.includes('kup teraz')) {
    return 'buy_now';
  }
  if (normalized.includes('ogłoszenie') || normalized.includes('ogloszenie')) {
    return 'classified';
  }

  if ($card.find('[data-mlc-itembox-bidding-remaining-time]').length > 0) {
    return 'bidding';
  }
  return undefined;
}

function resolveCardCondition(
  $: cheerio.CheerioAPI,
  $card: cheerio.Cheerio<Element>
): ItemCondition | undefined {
  let detected: ItemCondition | undefined;
  $card.find('.mlc-itembox__params__param').each((_, el) => {
    if (detected !== undefined) {
      return;
    }
    const text = cleanText($(el).text());
    const match = text.match(/^Stan:\s*(.+)$/i);
    if (match?.[1]) {
      detected = normalizeItemCondition(match[1]);
    }
  });
  return detected;
}

/**
 * Parses an Allegro Lokalnie search results or seller profile HTML page into normalized
 * `NormalizedListingSummary` items, `totalCount`, and pagination metadata.
 */
export function parseListingPageHtml<TDomain extends string = LokalnieDomain>(
  html: string,
  domain: TDomain = DEFAULT_DOMAIN as TDomain
): ParsedListingPage<TDomain> {
  const $ = cheerio.load(html);
  const navigation = extractNavigation($);
  const ldMap = extractLdItemMap($, domain);
  const headingTitle = cleanText($('h1').first().text()) || undefined;

  const cards = $('article.mlc-itembox__container');
  const listings: NormalizedListingSummary<TDomain>[] = [];
  const origin = `https://${domain}`;

  cards.each((index, el) => {
    const $card = $(el);
    const $link = $card.find('a.mlc-card[href]').first();
    const rawHref = $link.attr('href')?.trim();
    if (!rawHref) {
      return;
    }

    let canonicalUrl: string;
    let slug: string | undefined;
    try {
      const resolved = new URL(rawHref, origin);
      const host = resolved.hostname.toLowerCase();
      if (
        resolved.protocol !== 'https:' ||
        (!host.endsWith('allegrolokalnie.pl') && !host.endsWith('allegro.pl'))
      ) {
        return;
      }
      canonicalUrl = `${resolved.origin}${resolved.pathname}`;
      const ofertaMatch = resolved.pathname.match(/^\/oferta\/([^/?#]+)/i);
      slug = ofertaMatch?.[1] || resolved.pathname.replace(/^\/+|\/+$/g, '') || undefined;
    } catch {
      return;
    }

    const followData = safeParseJson<{ offerId?: string }>(
      $card.find('[data-mlc-follow-button-controller]').first().attr('data-mlc-follow-button-controller')
    );
    const sponsorData = safeParseJson<{ offerId?: string }>(
      $card.find('[data-mlc-sponsor-modal-button]').first().attr('data-mlc-sponsor-modal-button')
    );
    const experimentData = safeParseJson<{ lokalnie_offer_id?: string | null }>(
      $link.attr('data-experiment-analytics')
    );

    const id =
      $link.attr('data-card-analytics-click')?.trim() ||
      followData?.offerId?.trim() ||
      sponsorData?.offerId?.trim() ||
      experimentData?.lokalnie_offer_id?.trim() ||
      slug ||
      `card-${index + 1}`;

    const ldMeta = slug ? ldMap.get(slug) : undefined;
    const rawTitle =
      cleanText($card.find('.mlc-itembox__title').first().text()) ||
      cleanText($card.find('.mlc-itembox__image img').first().attr('alt'));
    if (!rawTitle) {
      return;
    }

    const isSponsoredSlot = $card.find('.mlc-itembox__promoted-button').length > 0;
    const isPromoted =
      isSponsoredSlot || $card.find('.mlc-itembox__title--promoting').length > 0;

    const offerType = resolveCardOfferType($card);
    const rawPriceText = cleanText($card.find('.mlc-itembox__price .ml-offer-price').first().text());
    let priceAmount = parsePolishPricePln(rawPriceText);
    if (priceAmount === null && ldMeta?.price !== undefined) {
      priceAmount = ldMeta.price;
    }
    const previousAmount = parsePolishPricePln(
      cleanText($card.find('[data-testid="old-price-listing"]').first().text())
    );
    const negotiable = $card.find('.ml-negotiation-etiquette').length > 0;

    const price: NormalizedPrice = {
      amount: priceAmount,
      ...(previousAmount !== null ? { previousAmount } : {}),
      currency: ldMeta?.currency ?? 'PLN',
      display: formatPlnDisplay(priceAmount, rawPriceText || 'Cena niedostępna'),
      negotiable,
      free: priceAmount === 0 && offerType !== 'bidding',
      exchange: false,
    };

    const locationText = cleanText($card.find('.mlc-itembox__location').first().text());
    const smartEligible = $card.find('.mlc-smart-icon').length > 0;
    const deliveryAvailable =
      smartEligible || offerType === 'buy_now' || offerType === 'bidding';

    let isBusiness = false;
    $card.find('.ml-badges__badge').each((_, badgeEl) => {
      const badgeText = cleanText($(badgeEl).text()).toLowerCase();
      if (badgeText.includes('firma') || badgeText.includes('przedsiębiorc')) {
        isBusiness = true;
      }
    });

    const imgSrc = $card.find('.mlc-itembox__image img').first().attr('src')?.trim();
    const thumbnailUrl = imgSrc || ldMeta?.imageUrl;
    const condition = resolveCardCondition($, $card);

    let endingAt: string | undefined;
    let endingInSeconds: number | undefined;
    let biddersCount: number | undefined;
    let bidsCount: number | undefined;

    if (offerType === 'bidding') {
      const timerData = safeParseJson<{ endingAt?: string }>(
        $card
          .find('[data-mlc-itembox-bidding-remaining-time]')
          .first()
          .attr('data-mlc-itembox-bidding-remaining-time')
      );
      if (timerData?.endingAt) {
        endingAt = timerData.endingAt;
        endingInSeconds = computeAuctionTiming(timerData.endingAt).remainingSeconds;
      }
      const biddingPropsText = cleanText($card.find('.mlc-itembox__bidding-props').text());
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
  });

  return {
    listings,
    totalCount: extractTotalCount($, listings.length),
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

/**
 * @fileoverview node-html-parser-based Phoenix SSR HTML & React JSON island parsers for
 * authenticated Allegro Lokalnie `/konto/*` pages (page 1 only — upstream endpoints either
 * omit pagination islands or lack `data-mlc-listing-navigation` metadata, so callers slice
 * the returned page-1 results in memory):
 * - `/konto/oferty/obserwowane` (`data-followed-items.offers`)
 * - `/konto/wyszukiwania/obserwowane` (`data-followed-items.searches`)
 * - `/konto/oferty/licytuje` (`[data-testid="my-offers-list"]`)
 * - `/konto/oferty/kupione` (`data-my-account-bought.transactions`)
 */

import { parse, type HTMLElement } from 'node-html-parser';
import { DEFAULT_DOMAIN, type LokalnieDomain } from '../config/domains.js';
import type {
  RawBoughtTransactions,
  RawFollowedItemsOffers,
  RawFollowedItemsSearches,
} from '../types/api.js';
import type {
  NormalizedFavoriteItem,
  NormalizedListingSummary,
  NormalizedMyBidItem,
  NormalizedSavedSearch,
  OfferType,
} from '../types/domain.js';
import {
  cleanText,
  computeAuctionTiming,
  formatPlnDisplay,
  groszeToPln,
  parseListingIdOrUrl,
  parsePolishPricePln,
  safeParseJson,
} from '../utils/formatters.js';

function resolveOfferLocation(
  rawLocation: { city?: string; state?: string } | string | undefined
): { city?: string; region?: string; fullLocation: string } {
  if (typeof rawLocation === 'string') {
    const trimmed = rawLocation.trim();
    return {
      ...(trimmed ? { city: trimmed } : {}),
      fullLocation: trimmed,
    };
  }
  if (rawLocation && typeof rawLocation === 'object') {
    const city = typeof rawLocation.city === 'string' ? rawLocation.city.trim() : undefined;
    const region = typeof rawLocation.state === 'string' ? rawLocation.state.trim() : undefined;
    const fullLocation = [city, region].filter(Boolean).join(', ');
    return {
      ...(city ? { city } : {}),
      ...(region ? { region } : {}),
      fullLocation,
    };
  }
  return { fullLocation: '' };
}

function resolveAccountOfferUrl(rawUrl: string | undefined, domain: string): string | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const resolved = new URL(trimmed, `https://${domain}`);
    const host = resolved.hostname.toLowerCase();
    const normalizedDomain = domain.trim().toLowerCase();
    const isAllowedHost =
      host === normalizedDomain ||
      host === 'allegrolokalnie.pl' ||
      host.endsWith('.allegrolokalnie.pl') ||
      host === 'allegro.pl' ||
      host.endsWith('.allegro.pl');
    if (resolved.protocol !== 'https:' || !isAllowedHost) {
      return undefined;
    }
    return resolved.toString();
  } catch {
    return undefined;
  }
}

/**
 * Parses `/konto/oferty/obserwowane` HTML (`div[data-followed-items]`).
 * Parses page 1 only (`konto-obserwowane` renders no `data-mlc-listing-navigation` pagination metadata).
 */
export function parseFollowedOffersHtml<TDomain extends string = LokalnieDomain>(
  html: string,
  domain: TDomain = DEFAULT_DOMAIN as TDomain
): NormalizedFavoriteItem<TDomain>[] {
  const root = parse(html);
  const rawJson = root.querySelector('[data-followed-items]')?.getAttribute('data-followed-items');
  const parsed = safeParseJson<RawFollowedItemsOffers>(rawJson);
  const offers = Array.isArray(parsed?.offers) ? parsed.offers : [];

  const results: NormalizedFavoriteItem<TDomain>[] = [];
  for (const offer of offers) {
    const fallbackId = typeof offer.id === 'string' ? offer.id.trim() : '';
    const resolvedUrl =
      resolveAccountOfferUrl(offer.url, domain) ??
      (fallbackId
        ? resolveAccountOfferUrl(`/oferta/${encodeURIComponent(fallbackId)}`, domain)
        : undefined);
    if (!resolvedUrl) {
      continue;
    }

    let slug: string | undefined;
    try {
      slug = parseListingIdOrUrl(resolvedUrl).slug;
    } catch {
      // Non-standard archive path fallback
    }

    const priceCents =
      typeof offer.prices?.current_price_cents === 'number'
        ? offer.prices.current_price_cents
        : typeof offer.prices?.price_cents === 'number'
          ? offer.prices.price_cents
          : undefined;
    const pricePln = priceCents !== undefined ? groszeToPln(priceCents) : null;
    const isReduced = offer.prices?.reduced_price ?? offer.prices?.['reduced_price?'];
    const previousPln =
      typeof offer.prices?.initial_price_cents === 'number' &&
      priceCents !== undefined &&
      (isReduced === true ||
        (isReduced !== false && offer.prices.initial_price_cents > priceCents))
        ? groszeToPln(offer.prices.initial_price_cents)
        : undefined;

    const offerType: OfferType | undefined =
      offer.type === 'bidding' || offer.type === 'buy_now' || offer.type === 'classified'
        ? offer.type
        : undefined;

    const endingAt =
      offer.bidding_stats?.end_datetime ?? offer.bidding_stats?.ending_at ?? undefined;
    const endingInSeconds = endingAt
      ? computeAuctionTiming(endingAt).remainingSeconds
      : undefined;

    const summary: NormalizedListingSummary<TDomain> = {
      platform: 'allegro_lokalnie',
      id: offer.id,
      ...(slug ? { slug } : {}),
      title: offer.title,
      url: resolvedUrl,
      domain,
      price: {
        amount: pricePln,
        ...(previousPln !== undefined ? { previousAmount: previousPln } : {}),
        currency: 'PLN',
        display: formatPlnDisplay(pricePln),
        negotiable: Boolean(offer.prices?.negotiable),
        free: pricePln === 0 && offerType !== 'bidding',
        exchange: false,
      },
      location: resolveOfferLocation(offer.location),
      createdAt: '',
      ...(offer.image?.url ? { thumbnailUrl: offer.image.url } : {}),
      photosCount: offer.image?.url ? 1 : 0,
      isPromoted: false,
      isBusiness: false,
      deliveryAvailable: Boolean(offer.smart || offerType !== 'classified'),
      ...(offer.smart ? { smartEligible: true } : {}),
      ...(offerType ? { offerType } : {}),
      ...(offer.bidding_stats?.bidders_count !== undefined
        ? { biddersCount: offer.bidding_stats.bidders_count }
        : {}),
      ...(offer.bidding_stats?.bids_count !== undefined
        ? { bidsCount: offer.bidding_stats.bids_count }
        : {}),
      ...(endingAt ? { endingAt } : {}),
      ...(endingInSeconds !== undefined ? { endingInSeconds } : {}),
    };

    results.push({
      adId: offer.id,
      listing: summary,
    });
  }

  return results;
}

/**
 * Parses `/konto/wyszukiwania/obserwowane` HTML (`div[data-followed-items]`).
 * Parses page 1 only (`konto-wyszukiwania-obserwowane` renders no pagination island).
 */
export function parseSavedSearchesHtml(
  html: string,
  domain: LokalnieDomain = DEFAULT_DOMAIN
): NormalizedSavedSearch[] {
  const root = parse(html);
  const rawJson = root.querySelector('[data-followed-items]')?.getAttribute('data-followed-items');
  const parsed = safeParseJson<RawFollowedItemsSearches>(rawJson);
  const searches = Array.isArray(parsed?.searches) ? parsed.searches : [];

  return searches.map((entry) => {
    const resolvedUrl = resolveAccountOfferUrl(entry.url, domain);
    return {
      id: entry.id,
      ...(entry.title || entry.name ? { title: entry.title ?? entry.name } : {}),
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
      ...(entry.created_at ? { createdAt: entry.created_at } : {}),
      ...(typeof entry.notifications_enabled === 'boolean'
        ? { notificationsEnabled: entry.notifications_enabled }
        : {}),
    };
  });
}

/**
 * Parses `/konto/oferty/licytuje` HTML (`[data-testid="my-offers-list"]`).
 * Parses page 1 only (`konto-licytuje` renders no pagination island).
 */
export function parseMyBiddingHtml<TDomain extends string = LokalnieDomain>(
  html: string,
  domain: TDomain = DEFAULT_DOMAIN as TDomain
): NormalizedMyBidItem<TDomain>[] {
  const root = parse(html);
  const container = root.querySelector(
    '[data-testid="my-offers-list"], .mal-offers-listing__container'
  );
  if (!container || container.querySelector('.listing__body__empty-results') !== null) {
    return [];
  }

  const results: NormalizedMyBidItem<TDomain>[] = [];
  const seenUrls = new Set<string>();

  const rows = container.querySelectorAll(
    'article, [data-offer-id], .mal-offer-card, .mlc-itembox__container'
  );
  let candidates: HTMLElement[];
  if (rows.length > 0) {
    candidates = rows;
  } else {
    const parentSet = new Set<HTMLElement>();
    for (const anchor of container.querySelectorAll('a[href*="/oferta/"]')) {
      if (anchor.parentNode && anchor.parentNode.nodeType === 1) {
        parentSet.add(anchor.parentNode as HTMLElement);
      }
    }
    candidates = Array.from(parentSet);
  }

  for (let index = 0; index < candidates.length; index++) {
    const row = candidates[index]!;
    const link =
      row.tagName === 'A' && (row.getAttribute('href') ?? '').includes('/oferta/')
        ? row
        : row.querySelector('a[href*="/oferta/"]');
    const rawHref = link?.getAttribute('href')?.trim();
    if (!link || !rawHref) {
      continue;
    }

    const fullUrl = resolveAccountOfferUrl(rawHref, domain);
    if (!fullUrl || seenUrls.has(fullUrl)) {
      continue;
    }
    seenUrls.add(fullUrl);

    let slug: string | undefined;
    try {
      slug = parseListingIdOrUrl(fullUrl).slug;
    } catch {
      // Non-standard path
    }

    const offerId =
      row.getAttribute('data-offer-id')?.trim() ||
      row
        .querySelector('[data-card-analytics-click]')
        ?.getAttribute('data-card-analytics-click')
        ?.trim() ||
      slug ||
      `bid-${index + 1}`;

    const title =
      cleanText(row.querySelector('h2, h3, .mlc-itembox__title, [class*="title"]')?.text) ||
      cleanText(link.text) ||
      slug ||
      offerId;

    const pricePln = parsePolishPricePln(
      cleanText(row.querySelector('.ml-offer-price, [class*="price"]')?.text)
    );
    const rowTextLower = cleanText(row.text).toLowerCase();

    let status: NormalizedMyBidItem<TDomain>['status'] = 'active';
    if (rowTextLower.includes('wygrywasz') || rowTextLower.includes('najwyższa')) {
      status = 'winning';
    } else if (rowTextLower.includes('przebit') || rowTextLower.includes('przegrywasz')) {
      status = 'outbid';
    } else if (rowTextLower.includes('zakończon') || rowTextLower.includes('zakonczon')) {
      status = 'ended';
    }

    const endingAt = row.querySelector('time[datetime]')?.getAttribute('datetime')?.trim();

    results.push({
      platform: 'allegro_lokalnie',
      domain,
      offerId,
      title,
      url: fullUrl,
      status,
      pricePln,
      currency: 'PLN',
      ...(endingAt ? { endingAt } : {}),
    });
  }

  return results;
}

/**
 * Parses `/konto/oferty/kupione` HTML (`[data-my-account-bought]`).
 * Parses page 1 only (`konto-kupione` renders no `data-mlc-listing-navigation` pagination metadata).
 */
export function parseBoughtTransactionsHtml<TDomain extends string = LokalnieDomain>(
  html: string,
  domain: TDomain = DEFAULT_DOMAIN as TDomain
): NormalizedMyBidItem<TDomain>[] {
  const root = parse(html);
  const rawJson = root.querySelector('[data-my-account-bought]')?.getAttribute('data-my-account-bought');
  const parsed = safeParseJson<RawBoughtTransactions>(rawJson);
  const transactions = Array.isArray(parsed?.transactions) ? parsed.transactions : [];

  const items: NormalizedMyBidItem<TDomain>[] = [];
  for (const tx of transactions) {
    for (const txItem of tx.items ?? []) {
      const offerId = txItem.offer_id ?? txItem.id ?? tx.transaction_id;
      const slugTrimmed = txItem.slug?.trim();
      const url =
        resolveAccountOfferUrl(txItem.url, domain) ??
        (slugTrimmed
          ? resolveAccountOfferUrl(`/oferta/${encodeURIComponent(slugTrimmed)}`, domain)
          : undefined) ??
        `https://${domain}/`;
      const cents = txItem.price_cents ?? tx.total_price_cents;
      items.push({
        platform: 'allegro_lokalnie',
        domain,
        offerId,
        title: txItem.title ?? `Transaction ${tx.transaction_id}`,
        url,
        status: 'won',
        pricePln: typeof cents === 'number' ? groszeToPln(cents) : null,
        currency: 'PLN',
        transactionId: tx.transaction_id,
      });
    }
  }

  return items;
}

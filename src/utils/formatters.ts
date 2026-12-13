/**
 * @fileoverview Text normalization, Polish/Allegro parsing, Unicode word-boundary keyword
 * filtering, URL validation, auction math, and secret redaction utilities.
 */

import { DEFAULT_PAGE_SIZE, SUPPORTED_DOMAINS, type LokalnieDomain } from '../config/domains.js';
import { LokalnieError } from '../http/errors.js';
import type { ItemCondition, SortOption } from '../types/domain.js';
import { safeConvertPrice } from './currency.js';

/**
 * Verified Allegro Lokalnie minimum auction overbid increment in grosze (`100` = `1.00 PLN`).
 */
export const MINIMAL_OVERBID_CENTS = 100;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HTML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#34;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&euro;': '€',
  '&ndash;': '–',
  '&mdash;': '—',
  '&bull;': '•',
  '&hellip;': '…',
});

const CHAR_TRANSLITERATION_MAP: Readonly<Record<string, string>> = Object.freeze({
  ą: 'a',
  ć: 'c',
  ę: 'e',
  ł: 'l',
  ń: 'n',
  ó: 'o',
  ś: 's',
  ź: 'z',
  ż: 'z',
  ă: 'a',
  â: 'a',
  î: 'i',
  ș: 's',
  ş: 's',
  ț: 't',
  ţ: 't',
  ã: 'a',
  á: 'a',
  à: 'a',
  ç: 'c',
  é: 'e',
  ê: 'e',
  í: 'i',
  õ: 'o',
  ô: 'o',
  ú: 'u',
});

const DOMAINS_BY_LENGTH: readonly LokalnieDomain[] = Object.freeze(
  [...SUPPORTED_DOMAINS].sort((a, b) => b.length - a.length)
);

/**
 * Lowercases text and folds Polish/Latin diacritics (including `ł -> l`) for matching.
 */
export function foldDiacritics(input: string): string {
  const lower = input.toLowerCase();
  let transliterated = '';
  for (const ch of lower) {
    transliterated += Object.prototype.hasOwnProperty.call(CHAR_TRANSLITERATION_MAP, ch)
      ? CHAR_TRANSLITERATION_MAP[ch]!
      : ch;
  }
  return transliterated.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Normalizes a city, region, or category path into an Allegro Lokalnie URL slug.
 */
export function normalizeSlug(input: string): string {
  const folded = foldDiacritics(input.trim());
  if (!folded) {
    return '';
  }

  return folded
    .replace(/>/g, '/')
    .replace(/[^a-z0-9/]+/g, '-')
    .replace(/-*\/+-*/g, '/')
    .replace(/-+/g, '-')
    .replace(/^[-/]+|[-/]+$/g, '');
}

/**
 * Checks whether every whitespace-delimited token in `query` appears in `title`
 * (case- and diacritic-insensitive).
 */
export function matchesTitleTokens(title: string, query: string): boolean {
  const queryTokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (queryTokens.length === 0) {
    return true;
  }

  const lowerTitle = title.toLowerCase();
  const foldedTitle = foldDiacritics(lowerTitle);

  return queryTokens.every((token) => {
    if (lowerTitle.includes(token)) {
      return true;
    }
    const foldedToken = foldDiacritics(token);
    return foldedToken.length > 0 && foldedTitle.includes(foldedToken);
  });
}

function safeFromCodePoint(code: number, fallback: string): string {
  if (
    !Number.isInteger(code) ||
    code < 0 ||
    code > 0x10ffff ||
    (code >= 0xd800 && code <= 0xdfff)
  ) {
    return fallback;
  }
  return String.fromCodePoint(code);
}

/**
 * Strips HTML markup from descriptions safely, handling malformed numeric entities without throwing.
 */
export function stripHtml(html: string | undefined | null): string {
  if (!html) {
    return '';
  }

  const textWithLineBreaks = html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|h[1-6]|tr)\s*>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '');

  const decodedText = textWithLineBreaks.replace(/&[a-zA-Z0-9#]+;/g, (entity) => {
    const lower = entity.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HTML_ENTITIES, lower)) {
      return HTML_ENTITIES[lower]!;
    }
    if (lower.startsWith('&#x')) {
      const code = Number.parseInt(lower.slice(3, -1), 16);
      return safeFromCodePoint(code, entity);
    }
    if (lower.startsWith('&#')) {
      const code = Number.parseInt(lower.slice(2, -1), 10);
      return safeFromCodePoint(code, entity);
    }
    return entity;
  });

  return decodedText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Decodes common HTML entities inside JSON-bearing DOM attributes before `JSON.parse`.
 */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&[a-zA-Z0-9#]+;/g, (entity) => {
    const lower = entity.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HTML_ENTITIES, lower)) {
      return HTML_ENTITIES[lower]!;
    }
    if (lower.startsWith('&#x')) {
      const code = Number.parseInt(lower.slice(3, -1), 16);
      return safeFromCodePoint(code, entity);
    }
    if (lower.startsWith('&#')) {
      const code = Number.parseInt(lower.slice(2, -1), 10);
      return safeFromCodePoint(code, entity);
    }
    return entity;
  });
}

/**
 * Extracts a supported `LokalnieDomain` from a full HTTP/HTTPS URL if present.
 */
export function extractDomainFromUrl(input: string): LokalnieDomain | undefined {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return undefined;
  }

  try {
    const hostname = new URL(trimmed).hostname.toLowerCase();
    for (const domain of DOMAINS_BY_LENGTH) {
      if (hostname === domain || hostname.endsWith(`.${domain}`)) {
        return domain;
      }
    }
  } catch {
    // Malformed URL string
  }
  return undefined;
}

/**
 * Masks any embedded password in a proxy URL (`http://user:***@host:port/`).
 */
export function maskProxyUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/(:\/\/[^:]+):([^@]+)@/, '$1:***@');
  }
}

/**
 * Redacts proxy passwords, session cookies (`_ui_key`, `wdctx`, `_cmuid`),
 * `Cookie`/`Set-Cookie` headers, `SFMyNTY` tokens, and CSRF tokens.
 */
export function redactSensitiveText(text: string, proxyUrl?: string): string {
  let sanitized = text;

  if (proxyUrl && proxyUrl.trim().length > 0) {
    const trimmedProxy = proxyUrl.trim();
    const masked = maskProxyUrl(trimmedProxy);
    if (sanitized.includes(trimmedProxy)) {
      sanitized = sanitized.split(trimmedProxy).join(masked);
    }

    try {
      const parsedProxy = new URL(trimmedProxy);
      if (parsedProxy.password) {
        const candidates = new Set<string>([parsedProxy.password]);
        try {
          candidates.add(decodeURIComponent(parsedProxy.password));
        } catch {
          // Ignore malformed percent-encoding
        }
        for (const secret of candidates) {
          if (secret.length >= 3 && sanitized.includes(secret)) {
            sanitized = sanitized.split(secret).join('***');
          }
        }
      }
    } catch {
      // Fallback generic redaction below
    }
  }

  return sanitized
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^/\s@]+)@/gi, '$1:***@')
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: ***')
    .replace(/(_ui_key=|wdctx=|_cmuid=)[^;\s"']+/gi, '$1***')
    .replace(/"(_ui_key|wdctx|_cmuid)"\s*:\s*"[^"]*"/gi, '"$1":"***"')
    .replace(/(x-csrf-token|csrf-token|_csrf_token)(["']?\s*[:=]\s*["']?)([^;\s"',}]+)/gi, '$1$2***')
    .replace(/SFMyNTY\.[A-Za-z0-9_+=/.-]+/g, 'SFMyNTY.***');
}

/**
 * Validates that a listing or account URL uses HTTPS without embedded credentials or custom ports
 * and points to a supported Allegro Lokalnie domain.
 *
 * @throws {LokalnieError} With code `INVALID_LISTING_URL` on validation failure.
 */
export function validateLokalnieHttpsUrl(rawUrl: string): { url: string; domain: LokalnieDomain } {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LokalnieError(`Invalid listing URL: "${trimmed}"`, 'INVALID_LISTING_URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new LokalnieError(
      `Unsupported URL protocol "${parsed.protocol}" for listing URL. Only HTTPS Allegro Lokalnie URLs are allowed.`,
      'INVALID_LISTING_URL'
    );
  }

  if (parsed.username || parsed.password) {
    throw new LokalnieError(
      'Embedded credentials are not allowed in listing URLs.',
      'INVALID_LISTING_URL'
    );
  }

  if (parsed.port !== '') {
    throw new LokalnieError(
      `Non-standard port "${parsed.port}" is not allowed in listing URLs.`,
      'INVALID_LISTING_URL'
    );
  }

  const domain = extractDomainFromUrl(parsed.toString());
  if (!domain) {
    throw new LokalnieError(
      `Unsupported listing URL host "${parsed.hostname}". Only official Allegro Lokalnie domains are permitted.`,
      'INVALID_LISTING_URL'
    );
  }

  return { url: parsed.toString(), domain };
}

/**
 * Structured result of parsing a user-supplied offer identifier (UUID, slug, relative path, or full URL).
 */
export interface ParsedListingIdentifier {
  uuid?: string;
  slug?: string;
  url?: string;
  detectedDomain?: LokalnieDomain;
  raw: string;
}

/**
 * Parses a listing identifier which may be:
 * - An offer UUID (`d23a918b-8908-45d4-8549-b64bc22122dc`)
 * - A full Allegro Lokalnie offer URL (`https://allegrolokalnie.pl/oferta/<slug>?...`)
 * - A relative `/oferta/<slug>` path
 * - A raw offer slug (`acer-predator-gamingowy-od-1-zl`)
 *
 * @throws {LokalnieError} With code `INVALID_LISTING_URL` if an HTTP/HTTPS URL points off-domain or uses HTTP.
 */
export function parseListingIdOrUrl(input: string): ParsedListingIdentifier {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new LokalnieError('Listing ID or URL cannot be empty.', 'INVALID_PARAMETERS');
  }

  if (UUID_REGEX.test(trimmed)) {
    return { uuid: trimmed.toLowerCase(), raw: trimmed };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const validated = validateLokalnieHttpsUrl(trimmed);
    const parsed = new URL(validated.url);
    const offerMatch = parsed.pathname.match(/^\/oferta\/([^/?#]+)/i);
    if (offerMatch?.[1]) {
      const candidate = offerMatch[1];
      if (UUID_REGEX.test(candidate)) {
        return {
          uuid: candidate.toLowerCase(),
          url: `${parsed.origin}/oferta/${candidate}`,
          detectedDomain: validated.domain,
          raw: trimmed,
        };
      }
      return {
        slug: candidate,
        url: `${parsed.origin}/oferta/${candidate}`,
        detectedDomain: validated.domain,
        raw: trimmed,
      };
    }
    throw new LokalnieError(
      `URL "${trimmed}" is not a valid Allegro Lokalnie offer URL (/oferta/<slug>).`,
      'INVALID_LISTING_URL'
    );
  }

  const relMatch = trimmed.match(/^\/?oferta\/([^/?#]+)/i);
  if (relMatch?.[1]) {
    const candidate = relMatch[1];
    if (UUID_REGEX.test(candidate)) {
      return { uuid: candidate.toLowerCase(), raw: trimmed };
    }
    return { slug: candidate, raw: trimmed };
  }

  const cleanSlug = trimmed.split(/[?#]/)[0]!.replace(/^\/+|\/+$/g, '');
  if (!cleanSlug || cleanSlug.includes('..') || !/^[a-z0-9][a-z0-9_-]*$/i.test(cleanSlug)) {
    throw new LokalnieError(
      `Invalid listing identifier "${trimmed}". Expected an offer UUID, clean slug, or https://allegrolokalnie.pl/oferta/<slug> URL.`,
      'INVALID_LISTING_URL'
    );
  }
  return { slug: cleanSlug, raw: trimmed };
}

/**
 * Normalizes a seller username or `/uzytkownik/<username>` URL without double-encoding
 * already percent-encoded handles like `Client%3A119157391`.
 *
 * @throws {LokalnieError} With code `INVALID_PARAMETERS` if blank/whitespace or invalid.
 */
export function normalizeSellerHandle(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new LokalnieError('Seller username cannot be empty.', 'INVALID_PARAMETERS');
  }

  let handle = trimmed;
  if (/^https?:\/\//i.test(handle)) {
    const validated = validateLokalnieHttpsUrl(handle);
    const parsed = new URL(validated.url);
    const match = parsed.pathname.match(/^\/uzytkownik\/([^/?#]+)/i);
    if (!match?.[1]) {
      throw new LokalnieError(
        `URL "${trimmed}" is not a valid seller profile URL (/uzytkownik/<username>).`,
        'INVALID_PARAMETERS'
      );
    }
    handle = match[1];
  } else {
    handle = handle.replace(/^\/?uzytkownik\//i, '').split(/[?#]/)[0]!;
  }

  try {
    handle = decodeURIComponent(handle);
  } catch {
    // Keep as-is if malformed percent-encoding
  }

  const cleaned = handle.trim();
  if (!cleaned || cleaned.includes('/') || cleaned.includes('..')) {
    throw new LokalnieError(`Invalid seller username "${input}".`, 'INVALID_PARAMETERS');
  }
  return cleaned;
}

/**
 * Options for post-query keyword filtering across listing titles and descriptions.
 */
export interface KeywordFilterOptions {
  excludeTerms?: string[];
  requireAllTerms?: string[];
}

function compileKeywordPattern(rawTerm: string): RegExp | undefined {
  if (typeof rawTerm !== 'string') {
    return undefined;
  }

  const folded = foldDiacritics(rawTerm).trim().replace(/\s+/g, ' ');
  if (!folded) {
    return undefined;
  }

  const escaped = folded.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped.replace(/ /g, '\\s+');
  const prefix = /^[\p{L}\p{N}\p{M}]/u.test(folded) ? '(?<![\\p{L}\\p{N}\\p{M}])' : '';
  const suffix = /[\p{L}\p{N}\p{M}]$/u.test(folded) ? '(?![\\p{L}\\p{N}\\p{M}])' : '';
  return new RegExp(`${prefix}${pattern}${suffix}`, 'u');
}

/**
 * Filters items using diacritic-folded Unicode word boundaries so `"box"` does not
 * match `"Xbox"` and `"uszkodzony"` does not match `"nieuszkodzony"`.
 */
export function filterListingKeywords<T extends { title?: string; description?: string }>(
  items: T[],
  options?: KeywordFilterOptions
): T[] {
  if (!options) {
    return items;
  }

  const excludePatterns =
    options.excludeTerms
      ?.map((term) => compileKeywordPattern(term))
      .filter((pattern): pattern is RegExp => pattern !== undefined) ?? [];

  const requirePatterns =
    options.requireAllTerms
      ?.map((term) => compileKeywordPattern(term))
      .filter((pattern): pattern is RegExp => pattern !== undefined) ?? [];

  if (excludePatterns.length === 0 && requirePatterns.length === 0) {
    return items;
  }

  return items.filter((item) => {
    const foldedTitle = typeof item.title === 'string' ? foldDiacritics(item.title) : '';
    const foldedDesc = typeof item.description === 'string' ? foldDiacritics(item.description) : '';

    if (excludePatterns.length > 0) {
      const isExcluded = excludePatterns.some(
        (pattern) =>
          (foldedTitle.length > 0 && pattern.test(foldedTitle)) ||
          (foldedDesc.length > 0 && pattern.test(foldedDesc))
      );
      if (isExcluded) {
        return false;
      }
    }

    if (requirePatterns.length > 0) {
      const hasAllRequired = requirePatterns.every(
        (pattern) => foldedTitle.length > 0 && pattern.test(foldedTitle)
      );
      if (!hasAllRequired) {
        return false;
      }
    }

    return true;
  });
}

/**
 * Deterministically sorts listing summaries/details for multi-query or auction aggregation.
 */
export function sortListingItems<T>(
  items: T[],
  sortBy?: SortOption,
  comparisonCurrency?: string
): T[] {
  if (!sortBy || sortBy === 'relevance' || sortBy === 'nearest' || items.length <= 1) {
    return items;
  }

  if (sortBy === 'price_asc' || sortBy === 'price_desc') {
    const getComparablePrice = (item: unknown): number | null => {
      const record = item as {
        price?:
          | {
              amount?: number | null;
              currency?: string;
              convertedAmount?: number | null;
              free?: boolean;
            }
          | string;
        amount?: number | null;
        currency?: string;
        convertedAmount?: number | null;
      };

      const p = record.price;
      const isObjectPrice = typeof p === 'object' && p !== null;
      if (isObjectPrice && p.free) {
        return 0;
      }

      const converted = isObjectPrice ? p.convertedAmount : record.convertedAmount;
      if (converted !== undefined && converted !== null) {
        return converted;
      }

      const amount = isObjectPrice ? p.amount : record.amount;
      if (amount === null || amount === undefined) {
        return null;
      }

      const currency = isObjectPrice ? p.currency : record.currency;
      if (comparisonCurrency && currency && currency !== comparisonCurrency) {
        const safe = safeConvertPrice(amount, currency, comparisonCurrency);
        return safe ?? amount;
      }
      return amount;
    };

    return [...items].sort((a, b) => {
      const priceA = getComparablePrice(a);
      const priceB = getComparablePrice(b);
      if (priceA === null && priceB === null) {
        return 0;
      }
      if (priceA === null) {
        return 1;
      }
      if (priceB === null) {
        return -1;
      }
      return sortBy === 'price_asc' ? priceA - priceB : priceB - priceA;
    });
  }

  if (sortBy === 'ending_soon') {
    return [...items].sort((a, b) => {
      const itemA = a as { endingAt?: string };
      const itemB = b as { endingAt?: string };
      const timeA = itemA.endingAt ? Date.parse(itemA.endingAt) : Number.NaN;
      const timeB = itemB.endingAt ? Date.parse(itemB.endingAt) : Number.NaN;
      const validA = !Number.isNaN(timeA);
      const validB = !Number.isNaN(timeB);
      if (validA && validB) {
        return timeA - timeB;
      }
      if (validA && !validB) {
        return -1;
      }
      if (!validA && validB) {
        return 1;
      }
      return 0;
    });
  }

  if (sortBy === 'newest') {
    return [...items].sort((a, b) => {
      const itemA = a as { createdAt?: string };
      const itemB = b as { createdAt?: string };
      const timeA = itemA.createdAt ? Date.parse(itemA.createdAt) : Number.NaN;
      const timeB = itemB.createdAt ? Date.parse(itemB.createdAt) : Number.NaN;
      const validA = !Number.isNaN(timeA);
      const validB = !Number.isNaN(timeB);
      if (validA && validB) {
        return timeB - timeA;
      }
      if (validA && !validB) {
        return -1;
      }
      if (!validA && validB) {
        return 1;
      }
      return 0;
    });
  }

  return items;
}

const ITEM_CONDITION_MAP: Readonly<Record<string, ItemCondition>> = Object.freeze({
  new: 'new',
  brand_new: 'new',
  newcondition: 'new',
  nowe: 'new',
  nowy: 'new',
  nowa: 'new',
  very_good: 'very_good',
  'very good': 'very_good',
  'bardzo dobry': 'very_good',
  'bardzo dobre': 'very_good',
  'bardzo-dobre': 'very_good',
  bardzo_dobry: 'very_good',
  used: 'used',
  usedcondition: 'used',
  visibly_used: 'used',
  'ze sladami uzytkowania': 'used',
  'ze-sladami-uzytkowania': 'used',
  uzywane: 'used',
  uzywany: 'used',
  uzywana: 'used',
  damaged: 'damaged',
  damagedcondition: 'damaged',
  broken: 'damaged',
  for_parts: 'damaged',
  uszkodzone: 'damaged',
  uszkodzony: 'damaged',
  uszkodzona: 'damaged',
});

/**
 * Normalizes Allegro Lokalnie / OLX / Schema.org condition values into `ItemCondition`.
 */
export function normalizeItemCondition(
  rawKey?: string,
  rawLabel?: string
): ItemCondition | undefined {
  for (const candidate of [rawKey, rawLabel]) {
    if (typeof candidate !== 'string') {
      continue;
    }
    const trimmed = candidate.trim();
    if (!trimmed) {
      continue;
    }
    const strippedSchema = trimmed.replace(/^https?:\/\/schema\.org\//i, '');
    const folded = foldDiacritics(strippedSchema).replace(/\s+/g, ' ');
    if (Object.prototype.hasOwnProperty.call(ITEM_CONDITION_MAP, folded)) {
      return ITEM_CONDITION_MAP[folded];
    }
  }
  return undefined;
}

/**
 * Maps `ItemCondition` filter values to Allegro Lokalnie `stan` query param strings.
 */
export function toAllegroConditionParam(condition: ItemCondition): string {
  switch (condition) {
    case 'new':
      return 'nowe';
    case 'very_good':
      return 'bardzo-dobre';
    case 'used':
      return 'ze-sladami-uzytkowania';
    case 'damaged':
      return 'uszkodzone';
  }
}

/**
 * Parses a localized Polish/EU/US price string (e.g. `"1 400,50 zł"`, `"1.400,50"`, `"1,400.50"`, `"3 zł"`)
 * into a numeric PLN float, or `null` if unparseable.
 */
export function parsePolishPricePln(rawPrice: string | undefined | null): number | null {
  if (!rawPrice) {
    return null;
  }
  const cleaned = rawPrice
    .replace(/\u00a0/g, ' ')
    .replace(/(?:zł\.?|zl\.?|pln)/gi, '')
    .replace(/\s+/g, '')
    .trim();
  if (!cleaned || !/\d/.test(cleaned)) {
    return null;
  }

  let normalized = cleaned;
  const lastComma = normalized.lastIndexOf(',');
  const lastDot = normalized.lastIndexOf('.');

  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) {
      // EU: 1.400,50
      normalized = normalized.replace(/\./g, '').replace(',', '.');
    } else {
      // US: 1,400.50
      normalized = normalized.replace(/,/g, '');
    }
  } else if (lastComma !== -1) {
    normalized = /^[1-9]\d{0,2}(?:,\d{3})+$/.test(normalized)
      ? normalized.replace(/,/g, '')
      : normalized.replace(',', '.');
  } else if (lastDot !== -1) {
    if (/^[1-9]\d{0,2}(?:\.\d{3})+$/.test(normalized)) {
      normalized = normalized.replace(/\./g, '');
    }
  }

  if (!/^\d+(?:\.\d+)?$/.test(normalized)) {
    return null;
  }
  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

/**
 * Parses Polish auction bidder/bid text (normalizing embedded newlines from SSR HTML):
 * - `"Nikt nie licytuje - bądź pierwszy!"` -> `{ biddersCount: 0, bidsCount: 0 }`
 * - `"0 osób licytuje"` -> `{ biddersCount: 0, bidsCount: 0 }`
 * - `"2 osoby złożyły 2 oferty"` -> `{ biddersCount: 2, bidsCount: 2 }`
 * - `"14 osób licytuje"` / `"1 osoba licytuje"` / `"3 osoby licytują"` -> `{ biddersCount }`
 * - `"5 ofert"` / `"2 oferty"` / `"1 oferta"` -> `{ bidsCount }`
 */
export function parsePolishBidderCounts(rawText: string | undefined | null): {
  biddersCount?: number;
  bidsCount?: number;
} {
  if (!rawText) {
    return {};
  }
  const text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) {
    return {};
  }

  if (/nikt nie licytuje/i.test(text)) {
    return { biddersCount: 0, bidsCount: 0 };
  }

  const combinedMatch = text.match(
    /(\d+)\s+os(?:oba|oby|ób)\s+złożył[aoąy]?\s+(\d+)\s+ofert[ęy]?/i
  );
  if (combinedMatch) {
    return {
      biddersCount: Number.parseInt(combinedMatch[1]!, 10),
      bidsCount: Number.parseInt(combinedMatch[2]!, 10),
    };
  }

  const biddersOnlyMatch = text.match(/(\d+)\s+os(?:oba|oby|ób)(?:\s+licytuj[eą]|$)/i);
  const bidsOnlyMatch = text.match(/(\d+)\s+ofert[aeyę]?/i);
  const biddersCount = biddersOnlyMatch ? Number.parseInt(biddersOnlyMatch[1]!, 10) : undefined;
  const bidsCount = bidsOnlyMatch
    ? Number.parseInt(bidsOnlyMatch[1]!, 10)
    : biddersCount === 0
      ? 0
      : undefined;

  return {
    ...(biddersCount !== undefined ? { biddersCount } : {}),
    ...(bidsCount !== undefined ? { bidsCount } : {}),
  };
}

/**
 * Converts a positive PLN float to integer grosze, rejecting `> 2` decimal places,
 * zero, negative, or non-finite values.
 *
 * @throws {LokalnieError} With code `INVALID_PARAMETERS` on invalid precision or range.
 */
export function plnToGrosze(amountPln: number, fieldName = 'amount'): number {
  if (typeof amountPln !== 'number' || !Number.isFinite(amountPln) || amountPln <= 0) {
    throw new LokalnieError(
      `Invalid ${fieldName}: "${String(amountPln)}" must be a positive finite number.`,
      'INVALID_PARAMETERS'
    );
  }

  const scaled = amountPln * 100;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-7) {
    throw new LokalnieError(
      `Invalid ${fieldName}: "${amountPln}" has more than 2 decimal places (sub-grosz amounts are not allowed).`,
      'INVALID_PARAMETERS'
    );
  }
  return rounded;
}

/**
 * Converts integer grosze to a 2-decimal PLN number.
 */
export function groszeToPln(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

/**
 * Computes the minimal valid next bid in grosze using Allegro Lokalnie's verified
 * `+100` grosze (`+1.00 PLN`) increment rule when bids already exist, or `currentPriceCents` on 0-bid offers.
 */
export function computeMinimalNextBidCents(
  currentPriceCents: number,
  hasExistingBids = true
): number {
  return hasExistingBids ? currentPriceCents + MINIMAL_OVERBID_CENTS : currentPriceCents;
}

/**
 * Computes exact auction ending status using `(endMs - nowMs) <= 0` so `< 1 s`
 * remaining auctions are never prematurely marked ended.
 */
export function computeAuctionTiming(
  endDatetime: string,
  nowMs: number = Date.now()
): { isEnded: boolean; remainingSeconds: number } {
  const endMs = Date.parse(endDatetime);
  if (Number.isNaN(endMs)) {
    return { isEnded: true, remainingSeconds: 0 };
  }
  const diffMs = endMs - nowMs;
  if (diffMs <= 0) {
    return { isEnded: true, remainingSeconds: 0 };
  }
  return {
    isEnded: false,
    remainingSeconds: Math.max(1, Math.ceil(diffMs / 1000)),
  };
}

/**
 * Computes 1-based SSR page index and slice offsets using `60` items/page.
 */
export function computePaginationSlice(
  offset = 0,
  limit = 20,
  pageSize: number = DEFAULT_PAGE_SIZE
): {
  startPage: number;
  startIndexInPage: number;
  pagesToFetch: number;
} {
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.max(1, Math.floor(limit));
  const startPage = Math.floor(safeOffset / pageSize) + 1;
  const startIndexInPage = safeOffset % pageSize;
  const endPage = Math.floor((safeOffset + safeLimit - 1) / pageSize) + 1;
  return {
    startPage,
    startIndexInPage,
    pagesToFetch: endPage - startPage + 1,
  };
}

/**
 * Safely parses a trimmed JSON string, returning `undefined` when blank or malformed.
 */
export function safeParseJson<T>(raw: string | undefined | null): T | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return undefined;
  }
}

/**
 * Replaces non-breaking spaces and collapses runs of whitespace into single spaces.
 */
export function cleanText(raw: string | undefined): string {
  return (raw ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Formats a PLN amount as `"1 234 zł"` or `"1 234,50 zł"`.
 */
export function formatPlnDisplay(amount: number | null, fallbackText = 'Cena niedostępna'): string {
  if (amount === null || !Number.isFinite(amount)) {
    return fallbackText;
  }
  const hasCents = Math.abs(amount - Math.round(amount)) > 1e-6;
  const formatted = hasCents
    ? amount.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : Math.round(amount).toLocaleString('pl-PL');
  return `${formatted.replace(/\u00a0/g, ' ')} zł`;
}

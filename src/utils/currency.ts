/**
 * @fileoverview Multi-currency price conversion utilities for `allegro-lokalnie-mcp`.
 *
 * Matches `olx-mcp-light/src/utils/currency.ts` for cross-MCP filtering parity,
 * including exact post-conversion range filtering so `Math.ceil` upstream bounds
 * never leak over-budget foreign-currency listings.
 */

import { LokalnieError } from '../http/errors.js';
import type { ConvertedPriceFilter } from '../types/domain.js';
import { logger } from './logger.js';

/**
 * Tuple of supported ISO 4217 currency codes for cross-market price filtering.
 */
export const SUPPORTED_CURRENCIES = [
  'PLN',
  'EUR',
  'RON',
  'BGN',
  'UAH',
  'KZT',
  'UZS',
  'INR',
  'IDR',
  'USD',
  'GBP',
  'CHF',
  'CZK',
] as const;

export type LokalnieCurrency = (typeof SUPPORTED_CURRENCIES)[number];

/**
 * Reference exchange rates expressed as units of target currency per `1 PLN`.
 */
export const DEFAULT_EXCHANGE_RATES_FROM_PLN: Readonly<Record<LokalnieCurrency, number>> =
  Object.freeze({
    PLN: 1,
    EUR: 0.233,
    RON: 1.16,
    BGN: 0.455,
    UAH: 10.35,
    KZT: 122.5,
    UZS: 3200,
    INR: 21.3,
    IDR: 4000,
    USD: 0.25,
    GBP: 0.195,
    CHF: 0.22,
    CZK: 5.85,
  });

const envRatesCache: {
  raw: string | undefined;
  rates: Readonly<Partial<Record<string, number>>>;
} = {
  raw: undefined,
  rates: Object.freeze({}),
};

/**
 * Parses optional runtime exchange rate overrides from `process.env.LOKALNIE_EXCHANGE_RATES_JSON`.
 */
export function getEnvExchangeRatesFromPln(): Readonly<Partial<Record<string, number>>> {
  const rawJson = process.env.LOKALNIE_EXCHANGE_RATES_JSON?.trim() ?? '';
  if (envRatesCache.raw === rawJson) {
    return envRatesCache.rates;
  }

  if (!rawJson) {
    envRatesCache.raw = rawJson;
    envRatesCache.rates = Object.freeze({});
    return envRatesCache.rates;
  }

  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.warn(
        'LOKALNIE_EXCHANGE_RATES_JSON must be a JSON object mapping currency codes to rates.'
      );
      envRatesCache.raw = rawJson;
      envRatesCache.rates = Object.freeze({});
      return envRatesCache.rates;
    }

    const validOverrides: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const code = key.trim().toUpperCase();
      const numericRate = typeof value === 'number' ? value : Number.NaN;
      if (code && Number.isFinite(numericRate) && numericRate > 0) {
        validOverrides[code] = numericRate;
      } else {
        logger.warn(
          `Ignoring invalid exchange rate for "${key}" in LOKALNIE_EXCHANGE_RATES_JSON: must be a positive finite number.`
        );
      }
    }
    envRatesCache.raw = rawJson;
    envRatesCache.rates = Object.freeze(validOverrides);
    return envRatesCache.rates;
  } catch (error) {
    logger.warn('Failed to parse LOKALNIE_EXCHANGE_RATES_JSON; falling back to default rates.', error);
    envRatesCache.raw = rawJson;
    envRatesCache.rates = Object.freeze({});
    return envRatesCache.rates;
  }
}

export function isSupportedCurrency(value: string): value is LokalnieCurrency {
  const normalized = value.trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(DEFAULT_EXCHANGE_RATES_FROM_PLN, normalized);
}

export function normalizeCurrencyCode(currency: string): LokalnieCurrency {
  const normalized = currency.trim().toUpperCase();
  if (!isSupportedCurrency(normalized)) {
    throw new LokalnieError(
      `Unsupported currency "${currency}". Supported currencies: ${SUPPORTED_CURRENCIES.join(', ')}`,
      'INVALID_PARAMETERS'
    );
  }
  return normalized;
}

function resolveRateFromPln(
  currency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): number {
  const normalized = currency.trim().toUpperCase();
  const customRate = customRatesFromPln?.[normalized];
  if (customRate !== undefined) {
    if (!Number.isFinite(customRate) || customRate <= 0) {
      throw new LokalnieError(
        `Invalid custom exchange rate for "${normalized}": must be a positive finite number.`,
        'INVALID_PARAMETERS'
      );
    }
    return customRate;
  }

  const envRates = getEnvExchangeRatesFromPln();
  const envRate = envRates[normalized];
  if (envRate !== undefined) {
    return envRate;
  }

  const validCurrency = normalizeCurrencyCode(normalized);
  return DEFAULT_EXCHANGE_RATES_FROM_PLN[validCurrency];
}

/**
 * Converts `amount` from `fromCurrency` to `toCurrency` without ceiling rounding.
 */
export function convertPriceExact(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): number {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new LokalnieError(
      `Invalid price amount "${String(amount)}": must be a non-negative finite number.`,
      'INVALID_PARAMETERS'
    );
  }

  const fromCode = fromCurrency.trim().toUpperCase();
  const toCode = toCurrency.trim().toUpperCase();

  const fromRate = resolveRateFromPln(fromCode, customRatesFromPln);
  const toRate = resolveRateFromPln(toCode, customRatesFromPln);

  if (fromCode === toCode || amount === 0) {
    return amount;
  }

  return Number(((amount / fromRate) * toRate).toFixed(9));
}

/**
 * Converts `amount` from `fromCurrency` to `toCurrency`, rounding up (`Math.ceil`) when currencies differ.
 */
export function convertPrice(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): number {
  const cleanConverted = convertPriceExact(amount, fromCurrency, toCurrency, customRatesFromPln);
  const fromCode = fromCurrency.trim().toUpperCase();
  const toCode = toCurrency.trim().toUpperCase();

  if (fromCode === toCode || amount === 0) {
    return cleanConverted;
  }

  return Math.max(1, Math.ceil(cleanConverted));
}

/**
 * Converts `amount` from `fromCurrency` to `toCurrency`, rounding down (`Math.floor`) when currencies differ.
 * Used for lower-bound upstream price filters so valid foreign-currency listings are not excluded prior to exact post-filtering.
 */
export function convertPriceFloor(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): number {
  const cleanConverted = convertPriceExact(amount, fromCurrency, toCurrency, customRatesFromPln);
  const fromCode = fromCurrency.trim().toUpperCase();
  const toCode = toCurrency.trim().toUpperCase();

  if (fromCode === toCode || amount === 0) {
    return cleanConverted;
  }

  return Math.max(0, Math.floor(cleanConverted));
}

/**
 * Post-filters listings whose upstream PLN query used a ceiling-rounded foreign currency bound
 * so items exceeding `originalMaxPrice` or below `originalMinPrice` in `originalCurrency` are dropped.
 */
export function filterListingsByConvertedPrice<
  T extends { price: { amount: number | null; currency: string } },
>(
  listings: T[],
  priceFilter: ConvertedPriceFilter | undefined,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): T[] {
  if (
    !priceFilter?.isConverted ||
    (priceFilter.originalMinPrice === undefined && priceFilter.originalMaxPrice === undefined)
  ) {
    return listings;
  }

  return listings.filter((listing) => {
    if (listing.price.amount === null) {
      return true;
    }

    try {
      const exactAmount = convertPriceExact(
        listing.price.amount,
        listing.price.currency,
        priceFilter.originalCurrency,
        customRatesFromPln
      );
      if (
        priceFilter.originalMinPrice !== undefined &&
        exactAmount < priceFilter.originalMinPrice
      ) {
        return false;
      }
      if (
        priceFilter.originalMaxPrice !== undefined &&
        exactAmount > priceFilter.originalMaxPrice
      ) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  });
}

export function safeConvertPrice(
  amount: number | null,
  fromCurrency: string,
  toCurrency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): number | null {
  if (amount === null || !Number.isFinite(amount) || amount < 0) {
    return null;
  }
  try {
    return convertPrice(amount, fromCurrency, toCurrency, customRatesFromPln);
  } catch {
    return null;
  }
}

export function convertPriceFilter(
  minPrice: number | undefined,
  maxPrice: number | undefined,
  fromCurrency: string | undefined,
  targetCurrency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): ConvertedPriceFilter | undefined {
  if (minPrice !== undefined && (!Number.isFinite(minPrice) || minPrice < 0)) {
    throw new LokalnieError(
      `Invalid minPrice "${String(minPrice)}": must be a non-negative finite number.`,
      'INVALID_PARAMETERS'
    );
  }
  if (maxPrice !== undefined && (!Number.isFinite(maxPrice) || maxPrice < 0)) {
    throw new LokalnieError(
      `Invalid maxPrice "${String(maxPrice)}": must be a non-negative finite number.`,
      'INVALID_PARAMETERS'
    );
  }
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
    throw new LokalnieError(
      `Invalid price range: minPrice (${minPrice}) cannot be greater than maxPrice (${maxPrice}).`,
      'INVALID_PARAMETERS'
    );
  }

  const trimmedFrom = fromCurrency?.trim();
  if (!trimmedFrom && minPrice === undefined && maxPrice === undefined) {
    return undefined;
  }

  const normalizedTarget = targetCurrency.trim().toUpperCase();
  const normalizedSource = trimmedFrom ? trimmedFrom.toUpperCase() : normalizedTarget;

  resolveRateFromPln(normalizedSource, customRatesFromPln);
  resolveRateFromPln(normalizedTarget, customRatesFromPln);

  const isConverted = normalizedSource !== normalizedTarget;
  const effectiveMinPrice =
    minPrice !== undefined
      ? convertPriceFloor(minPrice, normalizedSource, normalizedTarget, customRatesFromPln)
      : undefined;
  const effectiveMaxPrice =
    maxPrice !== undefined
      ? convertPrice(maxPrice, normalizedSource, normalizedTarget, customRatesFromPln)
      : undefined;

  return {
    ...(minPrice !== undefined ? { originalMinPrice: minPrice } : {}),
    ...(maxPrice !== undefined ? { originalMaxPrice: maxPrice } : {}),
    originalCurrency: normalizedSource,
    ...(effectiveMinPrice !== undefined ? { effectiveMinPrice } : {}),
    ...(effectiveMaxPrice !== undefined ? { effectiveMaxPrice } : {}),
    targetCurrency: normalizedTarget,
    isConverted,
  };
}

import { afterEach, describe, expect, it } from 'vitest';
import { CATEGORY_PRESETS, resolveCategoryPath } from '../../src/config/categories.js';
import {
  DEFAULT_DOMAIN,
  DEFAULT_PAGE_SIZE,
  getDomainConfig,
  isSupportedDomain,
  resolveSingleDomain,
  SUPPORTED_DOMAINS,
} from '../../src/config/domains.js';
import { resolveToolMode } from '../../src/config/tool-mode.js';
import { LokalnieError } from '../../src/http/errors.js';
import {
  executeToolHandler,
  normalizeToolPrefix,
  toToolError,
  toToolSuccess,
  withExtraContent,
} from '../../src/tools/response.js';
import type {
  BasicListingSummary,
  LokalniePlatform,
  NormalizedListingDetails,
  NormalizedSearchResult,
} from '../../src/types/domain.js';
import {
  convertPrice,
  convertPriceExact,
  convertPriceFilter,
  convertPriceFloor,
  filterListingsByConvertedPrice,
  isSupportedCurrency,
  normalizeCurrencyCode,
  safeConvertPrice,
} from '../../src/utils/currency.js';
import {
  computeAuctionTiming,
  computeMinimalNextBidCents,
  computePaginationSlice,
  filterListingKeywords,
  foldDiacritics,
  groszeToPln,
  maskProxyUrl,
  matchesTitleTokens,
  MINIMAL_OVERBID_CENTS,
  normalizeItemCondition,
  normalizeSellerHandle,
  normalizeSlug,
  parseListingIdOrUrl,
  parsePolishBidderCounts,
  parsePolishPricePln,
  plnToGrosze,
  redactSensitiveText,
  sortListingItems,
  toAllegroConditionParam,
  validateLokalnieHttpsUrl,
} from '../../src/utils/formatters.js';
import { SERVER_VERSION } from '../../src/version.js';

describe('Milestone 1 Foundation', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('Version, Tool Mode, Domains & 2-Segment Categories', () => {
    it('exports single-sourced SERVER_VERSION and resolves tool modes', () => {
      expect(SERVER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
      delete process.env.LOKALNIE_TOOL_MODE;
      expect(resolveToolMode()).toBe('full');
      process.env.LOKALNIE_TOOL_MODE = 'basic';
      expect(resolveToolMode()).toBe('basic');
      process.env.LOKALNIE_TOOL_MODE = 'LITE';
      expect(resolveToolMode()).toBe('basic');
      expect(resolveToolMode('full')).toBe('full');
    });

    it('enforces 60 items/page and resolves allegrolokalnie.pl domain aliases', () => {
      expect(DEFAULT_PAGE_SIZE).toBe(60);
      expect(SUPPORTED_DOMAINS).toEqual(['allegrolokalnie.pl']);
      expect(isSupportedDomain('allegrolokalnie.pl')).toBe(true);
      expect(isSupportedDomain('olx.pl')).toBe(false);
      expect(getDomainConfig(DEFAULT_DOMAIN).currency).toBe('PLN');

      expect(resolveSingleDomain()).toBe('allegrolokalnie.pl');
      expect(resolveSingleDomain('PL')).toBe('allegrolokalnie.pl');
      expect(resolveSingleDomain('Poland')).toBe('allegrolokalnie.pl');
      expect(resolveSingleDomain('lokalnie')).toBe('allegrolokalnie.pl');
      expect(() => resolveSingleDomain('allegro.de')).toThrow(LokalnieError);
    });

    it('resolves verified 2-segment category presets and rejects unsafe or unknown numeric IDs', () => {
      expect(CATEGORY_PRESETS.length).toBeGreaterThanOrEqual(15);
      expect(resolveCategoryPath('gpus')).toBe('podzespoly-komputerowe/karty-graficzne-260019');
      expect(resolveCategoryPath(260019)).toBe('podzespoly-komputerowe/karty-graficzne-260019');
      expect(resolveCategoryPath('laptopy')).toBe('komputery/laptopy-491');
      expect(
        resolveCategoryPath('https://allegrolokalnie.pl/oferty/podzespoly-komputerowe/procesory-257222')
      ).toBe('podzespoly-komputerowe/procesory-257222');
      expect(resolveCategoryPath('/oferty/elektronika/')).toBe('elektronika');
      expect(resolveCategoryPath('smartwatche-i-akcesoria/smartwatche-257988')).toBe(
        'smartwatche-i-akcesoria/smartwatche-257988'
      );

      expect(() => resolveCategoryPath('99999999')).toThrow(LokalnieError);
      expect(() => resolveCategoryPath('../etc/passwd')).toThrow(LokalnieError);
      expect(() => resolveCategoryPath('laptopy?typ=licytacja')).toThrow(LokalnieError);
    });

    it('supports <TDomain> generics and platform="allegro_lokalnie"', () => {
      type CustomDomain = 'allegrolokalnie.pl' | 'custom.example';
      const platform: LokalniePlatform = 'allegro_lokalnie';
      const summary: BasicListingSummary<CustomDomain> = {
        platform,
        domain: 'custom.example',
        id: 'abc',
        title: 'Test GPU',
        price: '500 zł',
        amount: 500,
        currency: 'PLN',
        location: 'Warszawa',
        createdAt: '2026-11-24T00:00:00Z',
        url: 'https://allegrolokalnie.pl/oferta/test-gpu',
      };
      const details: NormalizedListingDetails<CustomDomain> = {
        platform,
        id: 'abc',
        title: 'Test GPU',
        url: summary.url,
        domain: 'custom.example',
        price: {
          amount: 500,
          currency: 'PLN',
          display: '500 zł',
          negotiable: false,
          free: false,
          exchange: false,
        },
        location: { fullLocation: 'Warszawa' },
        createdAt: summary.createdAt,
        photosCount: 1,
        isPromoted: false,
        isBusiness: false,
        deliveryAvailable: true,
        description: 'Clean card',
        photos: [],
        parameters: [],
      };
      const searchResult: NormalizedSearchResult<CustomDomain> = {
        platform,
        domain: 'custom.example',
        totalCount: 1,
        returnedCount: 1,
        offset: 0,
        limit: 20,
        listings: [details],
      };

      expect(summary.platform).toBe('allegro_lokalnie');
      expect(searchResult.listings[0]?.domain).toBe('custom.example');
    });
  });

  describe('Tool Response & Prefix Helpers', () => {
    it('validates toolPrefix and formats success, image blocks, and errors', async () => {
      expect(normalizeToolPrefix()).toBe('');
      expect(normalizeToolPrefix('  lokalnie_  ')).toBe('lokalnie_');
      expect(() => normalizeToolPrefix('bad prefix')).toThrow(LokalnieError);

      const ok = toToolSuccess({ ok: true });
      expect(ok.isError).toBeUndefined();
      expect(JSON.parse(ok.content[0].text)).toEqual({ ok: true });

      const wrapped = await executeToolHandler(async () =>
        withExtraContent({ id: '1' }, [{ type: 'image', data: 'AAAA', mimeType: 'image/webp' }])
      );
      expect(wrapped.content).toHaveLength(2);
      expect(wrapped.content[1]).toEqual({ type: 'image', data: 'AAAA', mimeType: 'image/webp' });

      const err = await executeToolHandler(async () => {
        throw new Error('Unexpected failure');
      });
      expect(err.isError).toBe(true);
      expect(JSON.parse(err.content[0].text)).toMatchObject({
        error: true,
        code: 'UNKNOWN_ERROR',
        message: 'Unexpected failure',
      });

      const directErr = toToolError(new LokalnieError('Disabled', 'LIVE_BIDDING_DISABLED'));
      expect(JSON.parse(directErr.content[0].text)).toMatchObject({
        code: 'LIVE_BIDDING_DISABLED',
      });
    });
  });

  describe('Currency Conversion & Exact Post-Filtering', () => {
    it('supports currency codes, ceiling filter conversion, and exact post-filtering', () => {
      expect(isSupportedCurrency('pln')).toBe(true);
      expect(normalizeCurrencyCode('eur')).toBe('EUR');
      expect(() => normalizeCurrencyCode('XYZ')).toThrow(LokalnieError);

      // 100 EUR -> PLN using default rate 1 PLN = 0.233 EUR => ~429.18 PLN -> ceil = 430 PLN
      const filter = convertPriceFilter(undefined, 100, 'EUR', 'PLN');
      expect(filter?.isConverted).toBe(true);
      expect(filter?.effectiveMaxPrice).toBe(430);

      // A 430 PLN listing exceeds 100 EUR (430 * 0.233 = 100.19 EUR) and MUST be post-filtered out!
      const listings = [
        { id: '1', price: { amount: 429, currency: 'PLN' } },
        { id: '2', price: { amount: 430, currency: 'PLN' } },
        { id: '3', price: { amount: null, currency: 'PLN' } },
      ];
      const filtered = filterListingsByConvertedPrice(listings, filter);
      expect(filtered.map((x) => x.id)).toEqual(['1', '3']);

      expect(convertPriceExact(100, 'PLN', 'PLN')).toBe(100);
      expect(convertPrice(0, 'PLN', 'EUR')).toBe(0);
      expect(convertPriceFloor(0, 'PLN', 'EUR')).toBe(0);
      expect(convertPriceFloor(100, 'PLN', 'PLN')).toBe(100);
      expect(convertPriceFloor(100, 'EUR', 'PLN')).toBe(429);
      expect(convertPriceFloor(0.1, 'EUR', 'PLN')).toBe(0);
      expect(() => convertPriceFloor(-5, 'EUR', 'PLN')).toThrow(LokalnieError);
      expect(safeConvertPrice(null, 'PLN', 'EUR')).toBeNull();
    });

    it('widens converted lower bound with convertPriceFloor for tight equal min/max ranges', () => {
      // 100 EUR / 0.233 = 429.1845... PLN -> floor 429, ceil 430
      const tightFilter = convertPriceFilter(100, 100, 'EUR', 'PLN');
      expect(tightFilter).toEqual({
        originalMinPrice: 100,
        originalMaxPrice: 100,
        originalCurrency: 'EUR',
        effectiveMinPrice: 429,
        effectiveMaxPrice: 430,
        targetCurrency: 'PLN',
        isConverted: true,
      });

      // Exact range with custom rate (1 EUR = 0.25 PLN -> 100 EUR = 400 PLN)
      const exactFilter = convertPriceFilter(100, 100, 'EUR', 'PLN', { EUR: 0.25 });
      expect(exactFilter?.effectiveMinPrice).toBe(400);
      expect(exactFilter?.effectiveMaxPrice).toBe(400);
    });

    it('honors LOKALNIE_EXCHANGE_RATES_JSON env overrides and ignores invalid JSON', () => {
      process.env.LOKALNIE_EXCHANGE_RATES_JSON = JSON.stringify({ EUR: 0.25 });
      expect(convertPriceExact(100, 'PLN', 'EUR')).toBe(25);

      process.env.LOKALNIE_EXCHANGE_RATES_JSON = '{invalid-json';
      expect(convertPriceExact(100, 'PLN', 'EUR')).toBe(23.3);
    });
  });

  describe('Formatters, Keyword Boundaries, Auction Math & Secret Redaction', () => {
    it('folds Polish diacritics (including ł) and enforces Unicode word boundaries', () => {
      expect(foldDiacritics('Żółć Głośnik Łódź')).toBe('zolc glosnik lodz');
      expect(normalizeSlug('Łódź > Karty Graficzne')).toBe('lodz/karty-graficzne');
      expect(matchesTitleTokens('Głośnik JBL', 'glosnik jbl')).toBe(true);

      const items = [
        { title: 'Xbox Series X', description: 'Stan idealny, nieuszkodzony' },
        { title: 'iPhone 13', description: 'Pudełko box w zestawie' },
        { title: 'RTX 3060 uszkodzony', description: 'Na części' },
      ];

      // "box" must NOT exclude "Xbox Series X"; "uszkodzony" must NOT exclude "nieuszkodzony"
      const filtered = filterListingKeywords(items, {
        excludeTerms: ['box', 'uszkodzony'],
      });
      expect(filtered).toHaveLength(1);
      expect(filtered[0]?.title).toBe('Xbox Series X');

      const required = filterListingKeywords(items, {
        requireAllTerms: ['xbox', 'series'],
      });
      expect(required).toHaveLength(1);
    });

    it('parses Polish/EU/US price strings and Polish multi-line bidder plurals', () => {
      expect(parsePolishPricePln('1 400,50 zł')).toBe(1400.5);
      expect(parsePolishPricePln('1.400,50 zł')).toBe(1400.5);
      expect(parsePolishPricePln('1,400.50')).toBe(1400.5);
      expect(parsePolishPricePln('3 zł')).toBe(3);
      expect(parsePolishPricePln('500 zl')).toBe(500);
      expect(parsePolishPricePln('500 zł.')).toBe(500);
      expect(parsePolishPricePln('0,125 zł')).toBe(0.125);
      expect(parsePolishPricePln('0.125 zł')).toBe(0.125);
      expect(parsePolishPricePln('2,99')).toBe(2.99);
      expect(parsePolishPricePln('Za darmo')).toBeNull();

      expect(parsePolishBidderCounts('Nikt nie licytuje - bądź pierwszy!')).toEqual({
        biddersCount: 0,
        bidsCount: 0,
      });
      expect(parsePolishBidderCounts('0 osób licytuje')).toEqual({
        biddersCount: 0,
        bidsCount: 0,
      });
      expect(parsePolishBidderCounts('\n2\n osoby złożyły \n2\noferty\n')).toEqual({
        biddersCount: 2,
        bidsCount: 2,
      });
      expect(parsePolishBidderCounts('1 osoba licytuje')).toEqual({ biddersCount: 1 });
      expect(parsePolishBidderCounts('14 osób licytuje')).toEqual({ biddersCount: 14 });
      expect(parsePolishBidderCounts('12 osób obserwuje')).toEqual({});
      expect(parsePolishBidderCounts('5 ofert')).toEqual({ bidsCount: 5 });
    });

    it('validates integer grosze math, minimal bid steps, <1s snipe timing, and 60/page pagination', () => {
      expect(MINIMAL_OVERBID_CENTS).toBe(100);
      expect(plnToGrosze(123.45)).toBe(12345);
      expect(groszeToPln(12345)).toBe(123.45);
      expect(() => plnToGrosze(10.123)).toThrow(LokalnieError);
      expect(() => plnToGrosze(0)).toThrow(LokalnieError);
      expect(() => plnToGrosze(-5)).toThrow(LokalnieError);

      expect(computeMinimalNextBidCents(3000, false)).toBe(3000);
      expect(computeMinimalNextBidCents(3000, true)).toBe(3100);

      // < 1s remaining must NOT be marked ended!
      const nowMs = Date.parse('2026-11-30T22:46:42.000Z');
      expect(computeAuctionTiming('2026-11-30T22:46:42.500Z', nowMs)).toEqual({
        isEnded: false,
        remainingSeconds: 1,
      });
      expect(computeAuctionTiming('2026-11-30T22:46:42.000Z', nowMs)).toEqual({
        isEnded: true,
        remainingSeconds: 0,
      });

      expect(computePaginationSlice(0, 20)).toEqual({
        startPage: 1,
        startIndexInPage: 0,
        pagesToFetch: 1,
      });
      expect(computePaginationSlice(59, 5)).toEqual({
        startPage: 1,
        startIndexInPage: 59,
        pagesToFetch: 2,
      });
      expect(computePaginationSlice(60, 10)).toEqual({
        startPage: 2,
        startIndexInPage: 0,
        pagesToFetch: 1,
      });
    });

    it('parses listing IDs/URLs, normalizes seller handles without double-encoding, and rejects SSRF URLs', () => {
      expect(parseListingIdOrUrl('d23a918b-8908-45d4-8549-b64bc22122dc')).toEqual({
        uuid: 'd23a918b-8908-45d4-8549-b64bc22122dc',
        raw: 'd23a918b-8908-45d4-8549-b64bc22122dc',
      });
      expect(
        parseListingIdOrUrl(
          'https://allegrolokalnie.pl/oferta/acer-predator-gamingowy-od-1-zl?navCategoryId=2'
        )
      ).toMatchObject({
        slug: 'acer-predator-gamingowy-od-1-zl',
        url: 'https://allegrolokalnie.pl/oferta/acer-predator-gamingowy-od-1-zl',
        detectedDomain: 'allegrolokalnie.pl',
      });
      expect(() => validateLokalnieHttpsUrl('http://allegrolokalnie.pl/oferta/x')).toThrow(
        LokalnieError
      );
      expect(() => validateLokalnieHttpsUrl('https://evil.com/oferta/x')).toThrow(LokalnieError);
      expect(() =>
        validateLokalnieHttpsUrl('https://user:pass@allegrolokalnie.pl/oferta/x')
      ).toThrow(LokalnieError);

      expect(normalizeSellerHandle('/uzytkownik/Client%3A119157391')).toBe('Client:119157391');
      expect(normalizeSellerHandle('https://allegrolokalnie.pl/uzytkownik/polo08?page=2')).toBe(
        'polo08'
      );
      expect(() => normalizeSellerHandle('   ')).toThrow(LokalnieError);
    });

    it('sorts listings deterministically, normalizes conditions, and redacts secrets', () => {
      const sorted = sortListingItems(
        [
          { id: '2', endingAt: '2026-11-30T12:00:00Z' },
          { id: '1', endingAt: '2026-11-28T12:00:00Z' },
        ],
        'ending_soon'
      );
      expect(sorted.map((x) => x.id)).toEqual(['1', '2']);

      expect(normalizeItemCondition('very_good')).toBe('very_good');
      expect(normalizeItemCondition('visibly_used')).toBe('used');
      expect(normalizeItemCondition(undefined, 'NewCondition')).toBe('new');
      expect(toAllegroConditionParam('very_good')).toBe('bardzo-dobre');

      expect(maskProxyUrl('http://alice:s3cr3t@proxy.local:8080')).toBe(
        'http://alice:***@proxy.local:8080/'
      );
      const redacted = redactSensitiveText(
        'Failed via http://alice:s3cr3t@proxy.local:8080 with _ui_key=SFMyNTY.secret.sig x-csrf-token=tok12345',
        'http://alice:s3cr3t@proxy.local:8080'
      );
      expect(redacted).not.toContain('s3cr3t');
      expect(redacted).not.toContain('secret.sig');
      expect(redacted).not.toContain('tok12345');
    });
  });
});

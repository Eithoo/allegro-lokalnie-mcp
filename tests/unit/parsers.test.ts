import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseListingPageHtml } from '../../src/parsers/listing.parser.js';
import { parseOfferPageHtml } from '../../src/parsers/offer.parser.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

async function readFixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES_DIR, name), 'utf-8');
}

describe('Milestone 3 — Cheerio SSR Parsers against Real Fixtures', () => {
  describe('parseListingPageHtml', () => {
    it('parses all 60 GPU auction cards, pages_count, endingAt, and bidder counts from oferty-gpus-auctions.html', async () => {
      const html = await readFixture('oferty-gpus-auctions.html');
      const parsed = parseListingPageHtml(html, 'allegrolokalnie.pl');

      expect(parsed.title).toBe('Karty graficzne');
      expect(parsed.totalCount).toBe(145);
      expect(parsed.listings).toHaveLength(60);
      expect(parsed.navigation?.page).toBe(1);
      expect(parsed.navigation?.pages_count).toBe(3);
      expect(parsed.navigation?.has_next_page).toBe(true);

      const first = parsed.listings[0]!;
      expect(first.platform).toBe('allegro_lokalnie');
      expect(first.offerType).toBe('bidding');
      expect(first.price.amount).toBe(2604);
      expect(first.isPromoted).toBe(true);
      expect(first.isSponsoredSlot).toBe(true);
      expect(first.biddersCount).toBe(17);
      expect(first.endingAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(first.location.city).toBe('Łódź');
    });

    it('parses mixed offer types, discounts, negotiable badges, and promoted status from oferty-search-thinkpad.html', async () => {
      const html = await readFixture('oferty-search-thinkpad.html');
      const parsed = parseListingPageHtml(html, 'allegrolokalnie.pl');

      expect(parsed.listings).toHaveLength(60);
      expect(parsed.navigation?.pages_count).toBe(28);

      const types = new Set(parsed.listings.map((item) => item.offerType));
      expect(types.has('buy_now')).toBe(true);
      expect(types.has('bidding')).toBe(true);
      expect(types.has('classified')).toBe(true);

      const discounted = parsed.listings[0]!;
      expect(discounted.price.amount).toBe(475);
      expect(discounted.price.previousAmount).toBe(600);
      expect(discounted.price.negotiable).toBe(true);

      const organicCount = parsed.listings.filter((item) => !item.isPromoted).length;
      expect(organicCount).toBeGreaterThan(20);
    });

    it('parses seller profile listing cards from uzytkownik-listings.html', async () => {
      const html = await readFixture('uzytkownik-listings.html');
      const parsed = parseListingPageHtml(html, 'allegrolokalnie.pl');

      expect(parsed.listings).toHaveLength(4);
      expect(parsed.navigation?.has_next_page).toBe(false);
      expect(parsed.listings[0]?.slug).toBe('lenovo-thinkpad-t450s-14-hd-i55200u-12gb-ram-sd-256gb');
    });
  });

  describe('parseOfferPageHtml', () => {
    it('extracts anonymous active-bid auction state from oferta-auction-active.html', async () => {
      const html = await readFixture('oferta-auction-active.html');
      const parsed = parseOfferPageHtml(html);

      expect(parsed.details.offerType).toBe('bidding');
      expect(parsed.details.condition).toBe('used');
      expect(parsed.details.bidding).toBeDefined();
      expect(parsed.details.bidding?.source).toBe('anonymous_ssr');
      expect(parsed.details.bidding?.biddersCount).toBe(2);
      expect(parsed.details.bidding?.bidsCount).toBe(2);
      expect(parsed.details.bidding?.endDatetime).toBe('2026-11-30T22:46:42.644130Z');
      expect(parsed.details.bidding?.currentPriceCents).toBeGreaterThan(0);
      expect(parsed.details.bidding?.minimalNextBidCents).toBe(
        (parsed.details.bidding?.currentPriceCents ?? 0) + 100
      );
      expect(parsed.similarCarouselParams?.category_tree).toBe('navigation');
    });

    it('treats zero-bid anonymous auctions as minimalNextBidCents === currentPriceCents', async () => {
      const html = await readFixture('oferta-auction-zero-bids.html');
      const parsed = parseOfferPageHtml(html);

      expect(parsed.details.offerType).toBe('bidding');
      expect(parsed.details.condition).toBe('very_good');
      expect(parsed.details.bidding?.biddersCount).toBe(0);
      expect(parsed.details.bidding?.bidsCount).toBe(0);
      expect(parsed.details.bidding?.minimalNextBidCents).toBe(
        parsed.details.bidding?.currentPriceCents
      );
    });

    it('extracts full buy_now details, delivery options, parameters, and photos from oferta-buy-now.html', async () => {
      const html = await readFixture('oferta-buy-now.html');
      const parsed = parseOfferPageHtml(html);

      expect(parsed.details.offerType).toBe('buy_now');
      expect(parsed.details.price.amount).toBe(475);
      expect(parsed.details.price.previousAmount).toBe(600);
      expect(parsed.details.condition).toBe('very_good');
      expect(parsed.details.photos.length).toBeGreaterThan(0);
      expect(parsed.details.description).toContain('i5-5200U');
      expect(parsed.details.parameters.length).toBeGreaterThan(2);
      expect(parsed.details.deliveryOptions?.length).toBeGreaterThan(0);
      expect(parsed.details.seller?.isBusiness).toBe(false);
      expect(parsed.sellerCarouselHandle).toBe('polo08');
      expect(parsed.details.bidding).toBeUndefined();
    });

    it('extracts classified offer details cleanly from oferta-classified.html', async () => {
      const html = await readFixture('oferta-classified.html');
      const parsed = parseOfferPageHtml(html);

      expect(parsed.details.offerType).toBe('classified');
      expect(parsed.details.contactOptions?.buyNow).toBe(false);
      expect(parsed.details.contactOptions?.buyerProtection).toBe(false);
      expect(parsed.details.bidding).toBeUndefined();
    });

    it('extracts data-offer-bidding island and category breadcrumbs from oferta-auction-authed.html', async () => {
      const html = await readFixture('oferta-auction-authed.html');
      const parsed = parseOfferPageHtml(html);

      expect(parsed.rawBiddingIsland?.biddersCount).toBe(3);
      expect(parsed.rawBiddingIsland?.bidsCount).toBe(4);
      expect(parsed.details.bidding?.biddersCount).toBe(3);
      expect(parsed.details.bidding?.bidsCount).toBe(4);
      expect(parsed.details.categoryId).toBe('260019');
      expect(parsed.details.categoryPath).toContain('Karty graficzne');
      expect(parsed.details.smartEligible).toBe(true);
    });

    it('handles empty HTML, missing hrefs, malformed JSON islands, allegro.pl cards, and 0 PLN free listings', () => {
      const empty = parseListingPageHtml('', 'allegrolokalnie.pl');
      expect(empty.listings).toEqual([]);
      expect(empty.totalCount).toBe(0);

      const edgeHtml = `
        <html><body>
          <article class="mlc-itembox__container">
            <a class="mlc-card" data-experiment-analytics="{bad json}">
              <h3 class="mlc-itembox__title">No Href Card</h3>
            </a>
          </article>
          <article class="mlc-itembox__container">
            <a class="mlc-card" href="https://allegro.pl/oferta/commercial-item-99">
              <h3 class="mlc-itembox__title">Commercial Allegro Card</h3>
              <span class="mlc-itembox__offer-type mlc-itembox__offer-type--buy_now">Kup teraz</span>
              <div class="mlc-itembox__price"><span class="ml-offer-price">0 zł</span></div>
            </a>
          </article>
        </body></html>
      `;
      const edgeParsed = parseListingPageHtml(edgeHtml, 'allegrolokalnie.pl');
      expect(edgeParsed.listings).toHaveLength(1);
      expect(edgeParsed.listings[0]?.url).toBe('https://allegro.pl/oferta/commercial-item-99');
      expect(edgeParsed.listings[0]?.price.free).toBe(true);

      const missingBidderOfferHtml = `
        <html><head><link rel="canonical" href="/oferta/no-bidder-text" /></head>
        <body>
          <h1>Test Auction</h1>
          <div data-offer-analytics='{"offerId":"11111111-1111-4111-8111-111111111111","offer_type":"bidding","prices":{"price_cents":5000}}'></div>
          <span class="ml-icon-asset--timer-line"></span><time datetime="2099-01-01T00:00:00Z"></time>
        </body></html>
      `;
      const parsedMissing = parseOfferPageHtml(missingBidderOfferHtml, 'allegrolokalnie.pl');
      expect(parsedMissing.details.url).toBe('https://allegrolokalnie.pl/oferta/no-bidder-text');
      expect(parsedMissing.details.bidding?.minimalNextBidCents).toBe(5100);
    });
  });
});

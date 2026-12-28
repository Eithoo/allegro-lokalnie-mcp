import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  parseBoughtTransactionsHtml,
  parseFollowedOffersHtml,
  parseMyBiddingHtml,
  parseSavedSearchesHtml,
} from '../../src/parsers/account.parser.js';
import { parseListingPageHtml } from '../../src/parsers/listing.parser.js';
import { parseOfferPageHtml } from '../../src/parsers/offer.parser.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

async function readFixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES_DIR, name), 'utf-8');
}

describe('Milestone 3 — node-html-parser SSR Parsers against Real Fixtures', () => {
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

  describe('node-html-parser Migration Regressions', () => {
    it('decodes HTML-encoded JSON data-* attributes once without double-decoding &amp;quot;', () => {
      const followedHtml = `<div data-followed-items="{&quot;offers&quot;:[{&quot;id&quot;:&quot;offer-1&quot;,&quot;title&quot;:&quot;Laptop &amp;quot;Pro&#39; 14&quot;,&quot;url&quot;:&quot;/oferta/laptop-pro-14&quot;,&quot;type&quot;:&quot;buy_now&quot;,&quot;prices&quot;:{&quot;price_cents&quot;:123400}}]}"></div>`;
      const followed = parseFollowedOffersHtml(followedHtml, 'allegrolokalnie.pl');
      expect(followed).toHaveLength(1);
      expect(followed[0]?.listing?.title).toBe('Laptop &quot;Pro\' 14');

      const listingHtml = `<div data-mlc-listing-navigation="{&quot;page&quot;:1,&quot;pages_count&quot;:2,&quot;has_next_page&quot;:true,&quot;has_previous_page&quot;:false,&quot;tooltip&quot;:&quot;Info &amp;quot;A&#39;&quot;}"></div>`;
      const listing = parseListingPageHtml(listingHtml, 'allegrolokalnie.pl');
      expect(listing.navigation?.tooltip).toBe('Info &quot;A\'');

      const offerHtml = `<html><body><h1>Test</h1><div data-offer-analytics="{&quot;offerId&quot;:&quot;o-1&quot;,&quot;offer_type&quot;:&quot;buy_now&quot;,&quot;prices&quot;:{&quot;price_cents&quot;:5000}}" data-mlc-seller-details="{&quot;seller&quot;:{&quot;id&quot;:&quot;s-1&quot;,&quot;name&quot;:&quot;Jan &amp;quot;Kowalski&#39;&quot;}}"></div></body></html>`;
      const offer = parseOfferPageHtml(offerHtml, 'allegrolokalnie.pl');
      expect(offer.details.seller?.name).toBe('Jan &quot;Kowalski\'');
    });

    it('reads <script type="application/ld+json"> via rawText preserving &, quotes, and Unicode', () => {
      const ldHtml = `
        <html>
          <head>
            <script type="application/ld+json">
              {
                "@type": "ItemList",
                "itemListElement": [
                  {
                    "item": {
                      "url": "https://allegrolokalnie.pl/oferta/ld-json-test-1",
                      "image": "https://cdn.example.com/img?w=600&h=400",
                      "category": "RTV & AGD \\"Zażółć gęślą jaźń\\"",
                      "offers": { "price": 123, "priceCurrency": "PLN" }
                    }
                  }
                ]
              }
            </script>
          </head>
          <body>
            <article class="mlc-itembox__container">
              <a class="mlc-card" href="/oferta/ld-json-test-1">
                <h3 class="mlc-itembox__title">Zażółć &amp; Test</h3>
              </a>
            </article>
          </body>
        </html>
      `;
      const parsed = parseListingPageHtml(ldHtml, 'allegrolokalnie.pl');
      expect(parsed.listings).toHaveLength(1);
      expect(parsed.listings[0]?.title).toBe('Zażółć & Test');
      expect(parsed.listings[0]?.thumbnailUrl).toBe('https://cdn.example.com/img?w=600&h=400');
      expect(parsed.listings[0]?.price.amount).toBe(123);
    });

    it('handles missing .closest() ancestors in buildSsrBiddingStatus without throwing', () => {
      const noClosestHtml = `
        <html>
          <head><link rel="canonical" href="/oferta/no-closest-ancestors" /></head>
          <body>
            <h1>No Closest Auction</h1>
            <div data-offer-analytics='{"offerId":"22222222-2222-4222-8222-222222222222","offer_type":"bidding","prices":{"price_cents":5000}}'></div>
            <span class="ml-icon-asset--timer-line"></span>
            <span class="ml-icon-asset--auction-line"></span>
            <time datetime="2099-02-01T12:00:00Z"></time>
          </body>
        </html>
      `;
      const parsed = parseOfferPageHtml(noClosestHtml, 'allegrolokalnie.pl');
      expect(parsed.details.bidding?.endDatetime).toBe('2099-02-01T12:00:00Z');
      expect(parsed.details.bidding?.minimalNextBidCents).toBe(5100);
      expect(parsed.details.bidding?.biddersCount).toBeUndefined();
      expect(parsed.details.bidding?.bidsCount).toBeUndefined();
    });

    it('deduplicates fallback parents and checks A tag + /oferta/ href in parseMyBiddingHtml', () => {
      const fallbackHtml = `
        <div data-testid="my-offers-list">
          <div class="wrapper-row">
            <a href="/oferta/shared-parent-1"><h3>Shared Parent Item</h3></a>
            <a href="/oferta/shared-parent-2">Duplicate link in same parent</a>
            <span class="ml-offer-price">120 zł</span>
          </div>
          <div class="wrapper-row">
            <a href="/oferta/second-parent-1"><h3>Second Parent Item</h3></a>
            <span class="ml-offer-price">250 zł</span>
            <span>Wygrywasz</span>
          </div>
        </div>
      `;
      const fallbackItems = parseMyBiddingHtml(fallbackHtml, 'allegrolokalnie.pl');
      expect(fallbackItems).toHaveLength(2);
      expect(fallbackItems[0]?.url).toBe('https://allegrolokalnie.pl/oferta/shared-parent-1');
      expect(fallbackItems[0]?.pricePln).toBe(120);
      expect(fallbackItems[1]?.url).toBe('https://allegrolokalnie.pl/oferta/second-parent-1');
      expect(fallbackItems[1]?.status).toBe('winning');

      const anchorRowHtml = `
        <div data-testid="my-offers-list">
          <a data-offer-id="offer-a1" href="/oferta/anchor-row-item">Anchor Row Item</a>
          <a data-offer-id="ignored-non-oferta" href="/uzytkownik/someone">Not An Offer</a>
        </div>
      `;
      const anchorItems = parseMyBiddingHtml(anchorRowHtml, 'allegrolokalnie.pl');
      expect(anchorItems).toHaveLength(1);
      expect(anchorItems[0]?.offerId).toBe('offer-a1');
      expect(anchorItems[0]?.url).toBe('https://allegrolokalnie.pl/oferta/anchor-row-item');
    });

    it('returns empty results safely for empty HTML across all 6 document parsers', () => {
      expect(parseListingPageHtml('', 'allegrolokalnie.pl')).toEqual({
        listings: [],
        totalCount: 0,
      });

      const emptyOffer = parseOfferPageHtml('', 'allegrolokalnie.pl');
      expect(emptyOffer.details.id).toBe('');
      expect(emptyOffer.details.title).toBe('');
      expect(emptyOffer.details.photos).toEqual([]);
      expect(emptyOffer.details.parameters).toEqual([]);

      expect(parseFollowedOffersHtml('', 'allegrolokalnie.pl')).toEqual([]);
      expect(parseSavedSearchesHtml('', 'allegrolokalnie.pl')).toEqual([]);
      expect(parseMyBiddingHtml('', 'allegrolokalnie.pl')).toEqual([]);
      expect(parseBoughtTransactionsHtml('', 'allegrolokalnie.pl')).toEqual([]);
    });

    it('rejects lookalike Allegro hosts and joins split bidding-props elements with spaces', () => {
      const html = `
        <html><body>
          <article class="mlc-itembox__container">
            <a class="mlc-card" href="https://evilallegrolokalnie.pl/oferta/spoof-1">
              <h3 class="mlc-itembox__title">Spoofed Domain</h3>
            </a>
          </article>
          <article class="mlc-itembox__container">
            <a class="mlc-card" href="https://allegro.pl.evil.example/oferta/spoof-2">
              <h3 class="mlc-itembox__title">Suffix Spoof</h3>
            </a>
          </article>
          <article class="mlc-itembox__container">
            <a class="mlc-card" href="http://allegrolokalnie.pl/oferta/insecure-http">
              <h3 class="mlc-itembox__title">Insecure HTTP</h3>
            </a>
          </article>
          <article class="mlc-itembox__container">
            <a class="mlc-card" href="https://allegrolokalnie.pl/oferta/valid-bidding-props">
              <h3 class="mlc-itembox__title">Valid Bidding Card</h3>
              <span class="mlc-itembox__offer-type mlc-itembox__offer-type--bidding">Licytacja</span>
              <div class="mlc-itembox__price"><span class="ml-offer-price">100 zł</span></div>
              <span class="mlc-itembox__bidding-props">3 osoby licytują</span>
              <span class="mlc-itembox__bidding-props">5 ofert</span>
            </a>
          </article>
        </body></html>
      `;
      const parsed = parseListingPageHtml(html, 'allegrolokalnie.pl');
      expect(parsed.listings).toHaveLength(1);
      expect(parsed.listings[0]?.url).toBe('https://allegrolokalnie.pl/oferta/valid-bidding-props');
      expect(parsed.listings[0]?.biddersCount).toBe(3);
      expect(parsed.listings[0]?.bidsCount).toBe(5);
    });

    it('isolates malformed, javascript:, and off-domain URLs across all four account parsers', () => {
      const followedPayload = JSON.stringify({
        offers: [
          {
            id: 'offer-js',
            title: 'Fallback By Id',
            url: 'javascript:alert(1)',
            type: 'buy_now',
            prices: { price_cents: 1000 },
          },
          {
            id: 'offer-evil',
            title: 'External Lookalike',
            url: 'https://evilallegrolokalnie.pl/oferta/bad',
            type: 'buy_now',
            prices: { price_cents: 2000 },
          },
          {
            id: '',
            title: 'Unrecoverable Item',
            url: 'http://[invalid-url',
            type: 'buy_now',
            prices: { price_cents: 3000 },
          },
        ],
      }).replace(/"/g, '&quot;');
      const followed = parseFollowedOffersHtml(
        `<div data-followed-items="${followedPayload}"></div>`,
        'allegrolokalnie.pl'
      );
      expect(followed).toHaveLength(2);
      expect(followed[0]?.listing?.url).toBe('https://allegrolokalnie.pl/oferta/offer-js');
      expect(followed[1]?.listing?.url).toBe('https://allegrolokalnie.pl/oferta/offer-evil');

      const searchesPayload = JSON.stringify({
        searches: [
          { id: 's-ok', title: 'Valid', url: '/oferty/elektronika' },
          { id: 's-js', title: 'Unsafe JS', url: 'javascript:alert(1)' },
          { id: 's-ext', title: 'External', url: 'https://evilallegrolokalnie.pl/oferty' },
          { id: 's-bad', title: 'Malformed', url: 'https://[broken' },
        ],
      }).replace(/"/g, '&quot;');
      const searches = parseSavedSearchesHtml(
        `<div data-followed-items="${searchesPayload}"></div>`,
        'allegrolokalnie.pl'
      );
      expect(searches).toHaveLength(4);
      expect(searches[0]?.url).toBe('https://allegrolokalnie.pl/oferty/elektronika');
      expect(searches[1]?.url).toBeUndefined();
      expect(searches[2]?.url).toBeUndefined();
      expect(searches[3]?.url).toBeUndefined();

      const biddingHtml = `
        <div data-testid="my-offers-list">
          <article data-offer-id="bad-js">
            <a href="javascript:void('/oferta/x')">Bad JS</a>
          </article>
          <article data-offer-id="bad-host">
            <a href="https://evilallegrolokalnie.pl/oferta/spoof">Bad Host</a>
          </article>
          <article data-offer-id="bad-syntax">
            <a href="https://[broken/oferta/malformed">Bad Syntax</a>
          </article>
          <article data-offer-id="good-bid">
            <a href="/oferta/good-bid-1">Good Bid</a>
            <span class="ml-offer-price">50 zł</span>
          </article>
        </div>
      `;
      const bids = parseMyBiddingHtml(biddingHtml, 'allegrolokalnie.pl');
      expect(bids).toHaveLength(1);
      expect(bids[0]?.offerId).toBe('good-bid');
      expect(bids[0]?.url).toBe('https://allegrolokalnie.pl/oferta/good-bid-1');

      const boughtPayload = JSON.stringify({
        transactions: [
          {
            transaction_id: 'tx-1',
            total_price_cents: 5000,
            items: [
              {
                offer_id: 'o-1',
                title: 'Slug Fallback',
                url: 'javascript:alert(1)',
                slug: 'valid-slug-1',
              },
              {
                offer_id: 'o-2',
                title: 'Root Fallback',
                url: 'https://evilallegrolokalnie.pl/oferta/bad',
              },
              {
                offer_id: 'o-3',
                title: 'Malformed Fallback',
                url: 'https://[broken',
              },
            ],
          },
        ],
      }).replace(/"/g, '&quot;');
      const bought = parseBoughtTransactionsHtml(
        `<div data-my-account-bought="${boughtPayload}"></div>`,
        'allegrolokalnie.pl'
      );
      expect(bought).toHaveLength(3);
      expect(bought[0]?.url).toBe('https://allegrolokalnie.pl/oferta/valid-slug-1');
      expect(bought[1]?.url).toBe('https://allegrolokalnie.pl/');
      expect(bought[2]?.url).toBe('https://allegrolokalnie.pl/');
    });

    it('rejects notallegrolokalnie.pl, allegrolokalnie.pl.evil.com, and javascript:alert(1) across listing and all 4 account parsers', () => {
      const listingHtml = `
        <html><body>
          <article class="mlc-itembox__container">
            <a class="mlc-card" href="https://notallegrolokalnie.pl/oferta/spoof-1">
              <h3 class="mlc-itembox__title">Prefix Lookalike</h3>
            </a>
          </article>
          <article class="mlc-itembox__container">
            <a class="mlc-card" href="https://allegrolokalnie.pl.evil.com/oferta/spoof-2">
              <h3 class="mlc-itembox__title">Suffix Lookalike</h3>
            </a>
          </article>
          <article class="mlc-itembox__container">
            <a class="mlc-card" href="javascript:alert(1)">
              <h3 class="mlc-itembox__title">JS Protocol</h3>
            </a>
          </article>
          <article class="mlc-itembox__container">
            <a class="mlc-card" href="https://allegrolokalnie.pl/oferta/safe-card-1">
              <h3 class="mlc-itembox__title">Safe Card</h3>
            </a>
          </article>
        </body></html>
      `;
      const parsedListing = parseListingPageHtml(listingHtml, 'allegrolokalnie.pl');
      expect(parsedListing.listings).toHaveLength(1);
      expect(parsedListing.listings[0]?.url).toBe('https://allegrolokalnie.pl/oferta/safe-card-1');

      const followedPayload = JSON.stringify({
        offers: [
          { id: '', title: 'Prefix', url: 'https://notallegrolokalnie.pl/oferta/x', type: 'buy_now' },
          { id: '', title: 'Suffix', url: 'https://allegrolokalnie.pl.evil.com/oferta/x', type: 'buy_now' },
          { id: '', title: 'JS', url: 'javascript:alert(1)', type: 'buy_now' },
          { id: 'safe-fav', title: 'Safe', url: 'https://allegrolokalnie.pl/oferta/safe-fav', type: 'buy_now' },
        ],
      }).replace(/"/g, '&quot;');
      const followed = parseFollowedOffersHtml(
        `<div data-followed-items="${followedPayload}"></div>`,
        'allegrolokalnie.pl'
      );
      expect(followed).toHaveLength(1);
      expect(followed[0]?.adId).toBe('safe-fav');

      const searchesPayload = JSON.stringify({
        searches: [
          { id: 's-1', title: 'Prefix', url: 'https://notallegrolokalnie.pl/oferty' },
          { id: 's-2', title: 'Suffix', url: 'https://allegrolokalnie.pl.evil.com/oferty' },
          { id: 's-3', title: 'JS', url: 'javascript:alert(1)' },
        ],
      }).replace(/"/g, '&quot;');
      const searches = parseSavedSearchesHtml(
        `<div data-followed-items="${searchesPayload}"></div>`,
        'allegrolokalnie.pl'
      );
      expect(searches.map((s) => s.url)).toEqual([undefined, undefined, undefined]);

      const biddingHtml = `
        <div data-testid="my-offers-list">
          <article data-offer-id="b-1"><a href="https://notallegrolokalnie.pl/oferta/1">Prefix</a></article>
          <article data-offer-id="b-2"><a href="https://allegrolokalnie.pl.evil.com/oferta/2">Suffix</a></article>
          <article data-offer-id="b-3"><a href="javascript:alert('/oferta/3')">JS</a></article>
        </div>
      `;
      expect(parseMyBiddingHtml(biddingHtml, 'allegrolokalnie.pl')).toEqual([]);

      const boughtPayload = JSON.stringify({
        transactions: [
          {
            transaction_id: 'tx-sec',
            total_price_cents: 1000,
            items: [
              { offer_id: 'o-1', title: 'Prefix', url: 'https://notallegrolokalnie.pl/oferta/1' },
              { offer_id: 'o-2', title: 'Suffix', url: 'https://allegrolokalnie.pl.evil.com/oferta/2' },
              { offer_id: 'o-3', title: 'JS', url: 'javascript:alert(1)' },
            ],
          },
        ],
      }).replace(/"/g, '&quot;');
      const bought = parseBoughtTransactionsHtml(
        `<div data-my-account-bought="${boughtPayload}"></div>`,
        'allegrolokalnie.pl'
      );
      expect(bought.map((b) => b.url)).toEqual([
        'https://allegrolokalnie.pl/',
        'https://allegrolokalnie.pl/',
        'https://allegrolokalnie.pl/',
      ]);
    });
  });
});

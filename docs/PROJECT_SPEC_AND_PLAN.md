# `allegro-lokalnie-mcp`: Architecture Blueprint & Project Specification

## 1. Project Overview, Vision & Cross-MCP Architecture

`allegro-lokalnie-mcp` is an ultra-lightweight, zero-browser Model Context Protocol (MCP) server and TypeScript library for `allegrolokalnie.pl`, engineered to match [`olx-mcp-light`](https://github.com/Eithoo/olx-mcp-light) across reliability, token efficiency, security hardening, and multi-platform composability.

| Metric / Feature | Headless Browser Scrapers | `olx-mcp-light` (Benchmark) | `allegro-lokalnie-mcp` (Target) |
| :--- | :--- | :--- | :--- |
| **Language & Engine** | Playwright / Chromium | TypeScript + `got-scraping` (JSON REST) | **TypeScript (`Node >= 24`) + `got-scraping` + `cheerio` (SSR/GraphQL/REST)** |
| **Browser Dependency** | Required (~1–1.5 GB) | None | **None (Zero browser footprint)** |
| **Heap Memory** | ~250–600 MB | ~15 MB heap (~70 MB RSS) | **~20 MB heap (~80 MB RSS)** |
| **Process Startup** | 3,500–5,000 ms | < 150 ms | **< 150 ms** |
| **Live Query Latency** | 1,200–12,000 ms | ~150–500 ms | **~250–600 ms** |
| **HTML Extraction** | Fragile live selectors | JSON REST (+ `__PRERENDERED_STATE__`) | **`cheerio` CSS-selector DOM + JSON islands backed by real fixtures** |
| **Multi-MCP Composition** | Standalone only | `platform: 'olx'`, `<TDomain>`, `{ server?, toolPrefix? }` | **`platform: 'allegro_lokalnie'`, `<TDomain>`, `{ server?, toolPrefix? }`** |
| **24/7 Headless Linux** | Poor (memory bloat) | Ideal (featherweight) | **Ideal (residential IP + optional `LOKALNIE_PROXY_URL` + WAF cooldown)** |

### 1.1 4-Platform Ecosystem Contract

`allegro-lokalnie-mcp` is part of a 4-marketplace buyer and deal-monitoring system (OLX, Allegro Lokalnie, Vinted, and a 4th marketplace):
- **Dual Standalone + Importable Library:** Exposes both a stdio MCP binary (`dist/index.js`) and full ES module exports (`src/index.ts` + `package.json` `"exports"` map) so a future meta-aggregator can call `createLokalnieMcpServer({ server: hostServer, toolPrefix: 'lokalnie_' })` with atomic rollback on tool collision.
- **Discriminator & Generic Types:** Every normalized output object carries `platform: 'allegro_lokalnie'` and `domain`, with `<TDomain extends string = LokalnieDomain>` type parameters on all domain interfaces (`BasicListingSummary`, `NormalizedListingSummary`, `NormalizedListingDetails`, `NormalizedSearchResult`, `BasicSearchResult`, `NormalizedFavoritesResult`, `NormalizedBiddingStatus`).
- **Unified Search Schema:** Shared search inputs (`query`, `queries[]` max 10, `domain`, `min_price`, `max_price`, `currency`, `exclude_terms`, `require_all_terms`, `category`, `location`, `distance_km`, `delivery_only`, `condition`, `seller_type`, `exclude_promoted`, `title_only`, `sort_by`, `limit`, `offset`, `include_details`, `include_images`, `max_images_per_listing`) match `olx-mcp-light` semantics.

### 1.2 Zero-Auth Public & `basic` Mode Guarantee

Just like `olx-mcp-light`, **all read-only discovery and `--tool-mode basic` tools MUST work out of the box with zero authentication**:
- **10 Zero-Auth Read-Only Tools** (plus 3 pre-auth session tools = 13 tools usable before login): `check_health`, `search_listings_basic`, `search_listings`, `get_listing_details`, `get_seller_listings`, `get_similar_listings`, `suggest_locations_and_categories`, `discover_ending_auctions`, `get_bidding_status`, and `get_auth_status`.
- **All 4 `--tool-mode basic` Tools Work Anonymously:** `search_listings_basic`, `get_listing_details`, `discover_ending_auctions`, and `get_bidding_status`.
- **Dual-Path `get_bidding_status`:** Live probes on `2026-11-24` proved `GET /api/offers/biddings/{id}` returns **`HTTP 401`** anonymously. Anonymous callers MUST use an SSR HTML fallback on `/oferta/{slug}` (verified in Milestone 0), while authenticated sessions transparently upgrade to `GET /api/offers/biddings/{id}` (adding `leaderId`, `isWinning`, and `currentUserHighestBidCents`).
- **Anonymous `_ui_key` Anti-Trap:** Unauthenticated `GET /oferty/...` responses set `_ui_key`, `_cmuid`, and `wdctx` cookies. Raw `_ui_key` cookie presence MUST NEVER be treated as authenticated without confirming non-null `data-config.current_user.id` or a non-redirecting `/konto/*` response.

---

## 2. Empirical Platform Architecture & Verification Matrix

All endpoints are strictly partitioned into **Tier A** (live-verified `200 OK` on `2026-11-24`) and **Tier B** (observed in production JS bundles, **strictly gated on Milestone 0 live verification** before parser/service coding).

### 2.1 Tier A — Live-Verified Public Endpoints

1. **Search & Category Browse (`GET /oferty[/<categoryPath>][/q/<phrase>][/<citySlug>]`)**:
   - **Pagination:** **60 listings per SSR page** (`<article class="mlc-itembox__container">` / `.mlc-card.mlc-itembox`). Offset math: `page = Math.floor(offset / 60) + 1`, slice starting at `offset % 60`.
   - **Query Parameters:** `zrodlo=lokalnie` (default `source="lokalnie"` to exclude commercial `allegro.pl` B2C stubs) or `allegro`; `typ=kup-teraz|licytacja|ogloszenie`; `stan=nowe|bardzo-dobre|ze-sladami-uzytkowania|uszkodzone`; `price_from`, `price_to`; `city`, `odleglosc`; `dostawa_smart=1`; `page`.
   - **Sort Options (verified `<select name="sort">`):** `startingTime-desc` (default), `price-asc`, `price-desc`, `distanceFrom-asc`, plus `relevance-desc` on keyword queries. **No native ending-soon sort exists** (`endingTime` appeared `0` times in live HTML).
   - **Embedded Islands:**
     - `<script type="application/ld+json">` (`ItemList`): full-res `allegroimg.com` images, canonical URL, title, `itemCondition`, fallback price/currency.
     - Card DOM: UUID (`data-card-analytics-click`, `data-mlc-follow-button-controller`, `data-experiment-analytics`), slug link (`href="/oferta/<slug>?..."` vs `https://allegro.pl/...`), `<h3 class="mlc-itembox__title">`, `<span class="ml-offer-price__dollars">` + `.ml-offer-price__cents`, `<span data-testid="old-price-listing">`, `"do negocjacji"`, `mlc-itembox__offer-type--*`, `.mlc-smart-icon`, `#c2c` vs `#b2c` badges, `<address itemprop="address">`, and auction countdown `<span data-mlc-itembox-bidding-remaining-time='{"endingAt":"...Z"}'>` + Polish bidder text.
     - Pagination (`data-mlc-listing-navigation` / `data-mlc-listing-bottom-pagination`): **`snake_case`** JSON keys (`page`, `pages_count`, `has_next_page`, `has_previous_page`, `next_page_url`, `previous_page_url`).
2. **Offer Details (`GET /oferta/{slug}`)**:
   - Verified JSON islands: `data-offer-analytics`, `data-photo-carousel`, `data-mlc-seller-details` (includes unobfuscated `phoneNumber`/`email` when revealed), `data-seller-other-offers-carousel`, `data-mlc-show-offer-similar-offers-carousel` (`{ offer_id, category_id: "<uuid>", category_tree: "navigation" }` — must be forwarded verbatim), `data-mlc-sell-similar-product`.
   - DOM sections: `#offer-description-content` / `[itemprop="description"]`, `[data-mlc-param]` / `<dt>`/`<dd>`, `.mlc-delivery-option`.
   - **Open Milestone 0 Result:** Anonymous `/oferta/{slug}` renders a guest template without `data-offer-bidding`, embedding complete auction state via `data-offer-analytics.prices.price_cents`, `<time datetime="...">` next to `.ml-icon-asset--timer-line`, and `.ml-icon-asset--auction-line` text (`"2 osoby złożyły 2 oferty"` or `"Nikt nie licytuje - bądź pierwszy!"`).
3. **Batch Metadata (`POST /api/additionaldata/offers`)**: `{"offer_ids": [...]}` + `X-CSRF-Token` -> resolves UUIDs directly to canonical slugs (`item_id`), brand, category path, price, quantity, and `item_variant`.
4. **Public Absinthe GraphQL (`POST /mobile_api`)**: `citiesSuggestions`, `searchSuggestions`, `CompanyDetails`, `EUContactInfo`.
5. **Similar Offers (`GET /api/similar_offers`) & Seller Listings (`GET /uzytkownik/{username}[/{categoryPath}][/q/{phrase}]`)**: `/api/similar_offers` verified `200 OK` returning `{ offers: [...15 items...], similar_offers_listing_url }`; `/uzytkownik/{username}` verified `200 OK` (avoid double-encoding already percent-encoded `Client%3A...` handles).
6. **Verified 2-Segment Tech Category Presets** *(note: 4-segment paths `301`-redirect to `/oferty/elektronika`; canonical SEO URLs are 2-segment `<parent>/<leaf>-<id>`)*: `electronics` (`elektronika`), `computers` (`elektronika/komputery-2`), `pc_parts` (`komputery/podzespoly-komputerowe-4226`), `gpus` (`podzespoly-komputerowe/karty-graficzne-260019`), `cpus` (`podzespoly-komputerowe/procesory-257222`), `laptops` (`komputery/laptopy-491`), `desktops` (`komputery/komputery-stacjonarne-486`), `smartphones` (`telefony-i-akcesoria/smartfony-i-telefony-komorkowe-165`), `consoles` (`elektronika/konsole-i-automaty-122233`), `audio` (`rtv-i-agd/sprzet-audio-dla-domu-11`), `photography` (`elektronika/fotografia-8845`).

### 2.2 Tier B — Authenticated Endpoints (Verified in Milestone 0 on 2026-11-24)

- **OAuth & Plug Session:** `GET /auth/allegro` -> `allegro.pl/auth/oauth/authorize?client_id=lokalnie_prod2...` -> server-side Phoenix callback setting 30-day `HttpOnly` `_ui_key`, `<meta name="csrf-token">`, and `<html data-config="{ current_user: { id, email, resource_type, allegro_id, b2c, phone, smart_summary, ... }, user_token, socket_host }">`.
- **Live Auction API & Authed Offer Island:**
  - `GET /api/offers/biddings/{offerId}` (`200 OK` authenticated across all price brackets; `500` on `buy_now` UUIDs): `{ offer_id, seller_id, leader_id, current_price_cents, end_datetime, current_user_highest_bid_cents, is_participating }`.
  - Authenticated `/oferta/{slug}` adds `data-offer-bidding` (`biddersCount`, `bidsCount`, `isAvailable`, `isCurrentUserTheSeller`, `priceCents`, `endingAt`, `settled`, `transactionId`).
  - `PUT /api/offers/biddings/{offerId}` (`{"price_cents": <integer>}` + `X-CSRF-Token`); `offer.js` enforces flat **`minimalOverbidCents = 100` (`+1.00 PLN`)** across all price tiers and 5-minute anti-sniping extension in the final minute.
- **Account SSR Pages:** `GET /konto/oferty/licytuje` *(note: `/licytacje` returns `404`!)*, `GET /konto/oferty/kupione` (`data-my-account-bought.transactions[]`), `GET /konto/oferty/obserwowane` (`data-followed-items.offers[]`), `GET /konto/wyszukiwania/obserwowane` (`data-followed-items.searches[]`).
- **Authenticated GraphQL & REST:** `mutation setFollowing($offerId: BinaryId!, $state: Boolean!) { setFollowing(offerId: $offerId, state: $state) { state } }`, `mutation unfollowSearch($followedSearchId: BinaryId!) { unfollowSearch(followedSearchId: $followedSearchId) }`, and REST `PUT /api/offers/{offerId}/follow` (`{"state": <boolean>}`).
- **Phase 2 Recon:** `/wiadomosci` uses Phoenix LiveView (`data-phx-session`, `.inbox-layout`) over `wss://websockets.allegrolokalnie.pl:443` authenticated with `data-config.user_token`.

---

## 3. Complete Locked v1 MCP Tool Surface (**20 `full` / 4 `basic` Tools**)

Every tool uses `server.registerTool(name, { title, description, inputSchema, annotations }, handler)` with Zod schemas and accurate MCP annotations:

| # | Tool Name | Mode | Auth | Annotations (`R/D/I/O`)* | Key Parameters & Defaults | Upstream Source |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `check_health` | `full` | No | `T / F / T / T` | `probe_network=false`, `domain='allegrolokalnie.pl'` | Local diagnostics + optional `HEAD/GET` probe |
| 2 | `search_listings_basic` | **`basic`**, `full` | No | `T / F / T / T` | `query`, `queries[]` (max 10), `domain='allegrolokalnie.pl'`, `source='lokalnie'`, `offer_type`, `min_price`, `max_price`, `currency`, `exclude_terms`, `require_all_terms`, `category`, `location`, `offset=0`, `sort_by='newest'`, **`limit=10`** (1..50) | `GET /oferty/...` (`cheerio`) |
| 3 | `search_listings` | `full` | No | `T / F / T / T` | All `basic` params + `condition` (`new\|used\|damaged\|very_good`), `distance_km`, `delivery_only`, `seller_type`, `exclude_promoted`, `title_only`, `sort_by` (`+ending_soon\|nearest`), **`limit=20`** (1..50), `include_details`, `include_images`, `max_images_per_listing=2` | `GET /oferty/...` (+ optional `/oferta/{slug}`) |
| 4 | `get_listing_details` | **`basic`**, `full` | No | `T / F / T / T` | `listing_id` (UUID/slug/URL), `domain='allegrolokalnie.pl'`, `include_images=false`, **`max_images=5`** (1..20) | `/api/additionaldata/offers` -> `/oferta/{slug}` (+ `/api/offers/biddings/{id}` if authed) |
| 5 | `get_seller_listings` | `full` | No | `T / F / T / T` | `user_id` (username / `Client:<id>` / `/uzytkownik/...`, rejects blank), `include_company_info?`, `limit=20`, `offset=0`, `domain` | `GET /uzytkownik/{username}` + `CompanyDetails` |
| 6 | `get_similar_listings` | `full` | No | `T / F / T / T` | `listing_id` (UUID/slug/URL), `limit=10`, `domain` | `/oferta/{slug}` carousel island -> `GET /api/similar_offers` |
| 7 | `suggest_locations_and_categories` | `full` | No | `T / F / T / T` | `phrase`, `type='both'\|'cities'\|'categories'`, `domain` | `POST /mobile_api` (`citiesSuggestions` / `searchSuggestions`) |
| 8 | `login_start` | `full` | Pre | `F / F / T / F` | `domain='allegrolokalnie.pl'` | Generates OAuth authorize URL + Cookie/cURL/callback guide |
| 9 | `login_complete` | `full` | Pre | `F / F / F / T` | `credential` (`_ui_key`, `Cookie`, DevTools `cURL`, or callback URL), `domain` | Parses/exchanges credentials & verifies `current_user.id` |
| 10 | `get_auth_status` | `full` | No | `T / F / T / T` | `domain='allegrolokalnie.pl'`, `verify_remote=false` | Reads `AuthStorage` / env cookie + optional remote check |
| 11 | `logout` | `full` | Pre | `F / T / T / F` | `domain='allegrolokalnie.pl'` | Clears persisted session & cookie jar |
| 12 | `list_favorites` | `full` | Yes | `T / F / T / T` | `limit=20`, `offset=0`, `domain` | `GET /konto/oferty/obserwowane` (`data-followed-items`) |
| 13 | `add_favorite` | `full` | Yes | `F / F / T / T` | `listing_id`, `domain` | GraphQL `setFollowing(true)` / REST `/follow` |
| 14 | `remove_favorite` | `full` | Yes | `F / T / T / T` | `listing_id`, `domain` | GraphQL `setFollowing(false)` / REST `/follow` |
| 15 | `list_saved_searches` | `full` | Yes | `T / F / T / T` | `limit=20`, `offset=0`, `domain` | `GET /konto/wyszukiwania/obserwowane` (`data-followed-items`) |
| 16 | `remove_saved_search` | `full` | Yes | `F / T / T / T` | `search_id`, `domain` | GraphQL `unfollowSearch` |
| 17 | `discover_ending_auctions` | **`basic`**, `full` | No | `T / F / T / T` | `domain`, `category?`, `query?`, `max_minutes_left=120`, `min_price?`, `max_price?`, `currency?`, `exclude_terms?`, `require_all_terms?`, `exclude_promoted?`, `max_pages=3`, `limit=20` | 60-item SSR sweep on 2-segment `/oferty/<parent>/<leaf>?typ=licytacja` |
| 18 | `get_bidding_status` | **`basic`**, `full` | No | `T / F / T / T` | `listing_id` (UUID/slug/URL), `domain` | Anonymous SSR fallback; upgrades to `GET /api/offers/biddings/{id}` + `data-offer-bidding` when authed |
| 19 | `place_bid` | `full` | Yes | `F / T / F / T` | `listing_id`, `domain`, `bid_amount_pln?`, `max_price_limit_pln` (required), `skip_if_winning=true`, `dry_run=true`, `idempotency_key?` | `GET` status + 6-layer validation -> `PUT /api/offers/biddings/{id}` (`+100` gr min step) |
| 20 | `list_my_bids` | `full` | Yes | `T / F / T / T` | `include_won=true`, `limit=20`, `domain` | `GET /konto/oferty/licytuje` (& `/kupione`) |

*\*Annotations key (`R/D/I/O`): `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint` (`T` = `true`, `F` = `false`).*

**Deferred to Phase 2:** `list_messages`, `read_thread`, `send_message` (over `/wiadomosci` Phoenix Channels WebSockets, recon captured in Milestone 0).

---

## 4. Authentication, Session Security & Headless Linux Architecture

```mermaid
sequenceDiagram
    autonumber
    actor User as User / Operator
    participant Agent as AI Agent / Daemon
    participant MCP as allegro-lokalnie-mcp
    participant AL as allegrolokalnie.pl

    alt Headless Linux Daemon (Env Injection)
        Note over MCP: LOKALNIE_SESSION_COOKIE set in systemd/Docker env
        MCP->>AL: GET /konto/oferty/obserwowane (with _ui_key + _cmuid + wdctx)
        AL-->>MCP: 200 OK + data-config.current_user.id != null
    else Interactive MCP Auth
        User->>Agent: "Log me into Allegro Lokalnie"
        Agent->>MCP: login_start()
        MCP-->>Agent: OAuth URL + DevTools Cookie/cURL instructions
        User->>AL: Logs in via browser
        User->>Agent: Pastes _ui_key, Cookie header, cURL, or callback URL
        Agent->>MCP: login_complete(credential)
        MCP->>AL: Verify non-null current_user.id & extract X-CSRF-Token
        AL-->>MCP: 200 OK (authenticated user metadata)
        MCP->>MCP: Atomic write ~/.allegro-lokalnie/auth.json (0600 inside 0700 dir)
        MCP-->>Agent: Authenticated summary (redacted)
    end
```

### Mandatory Auth & Storage Invariants
1. **No Anonymous `_ui_key` False Positives:** Public `/oferty` pages issue an unauthenticated `_ui_key` cookie. Session validity requires non-null `data-config.current_user.id` (or non-redirecting `200 OK` on `/konto/*`).
2. **Env-Var Precedence:** `LOKALNIE_SESSION_COOKIE` overrides stale disk state; an expired `~/.allegro-lokalnie/auth.json` must **never** overwrite or mask a fresh env-injected cookie.
3. **Atomic Secure Storage:** Persist `auth.json` under `0o700` dir and `0o600` file permissions via temp-file + rename serialized by an async lock, mirroring `olx-mcp-light/src/auth/storage.ts`.
4. **Zero Silent Swallowing:** `LokalnieAuthError` and `LokalnieWafError` propagate directly to structured `toToolError()` responses and are never swallowed by fallback code paths.
5. **Secret Redaction:** Redact `_ui_key`, `Cookie`, `X-CSRF-Token`, and proxy passwords (`http://***:***@host:port`) in logs, error payloads, and `check_health` output (via public accessors, zero `as unknown` casts).

---

## 5. Auction Discovery & Defense-in-Depth `place_bid` Specification

### 5.1 `discover_ending_auctions` & `get_bidding_status`
- **60-Item SSR Sweep:** Milestone 0 confirmed `sort=startingTime-asc` is ignored (`identicalOrderToDesc: true`), while 2-segment leaf categories fit in few pages (`2` for CPUs, `3` for GPUs, `6` for laptops at `60`/page) and surface same-day endings on Page 1. Sweep `pages 1..min(pages_count, max_pages)`, parse `data-mlc-itembox-bidding-remaining-time` (`endingAt` UTC ISO-8601) + Polish bidder plurals (`0 osób`, `1 osoba`, `2-4 oferty`, `5+ ofert`, `osób licytuje`, `osoby licytują`).
- **Exact Ending Math:** Compute `isEnded = (endMs - nowMs) <= 0` (never `Math.floor(diff / 1000) <= 0`, which breaks `< 1 s` snipes). Inject `nowMs` clock for deterministic tests.
- **Post-Enrichment Filtering:** Whenever `get_bidding_status` or `includeDetails` updates an auction price or status, re-apply `minPrice`, `maxPrice`, `currency` exact bounds, and `isEnded` filters before returning.
- **Dual-Path `get_bidding_status`:** Anonymous calls parse SSR HTML from `/oferta/{slug}` (`source: 'anonymous_ssr'`); authenticated calls use `GET /api/offers/biddings/{offerId}` + `data-offer-bidding` (`source: 'authenticated_api'`).

### 5.2 Six-Layer Defense-in-Depth `place_bid` Guardrails
1. **`dry_run` defaults to `true`:** Validates auction availability, current price, minimum increment (`minimalOverbidCents = 100` grosze / `+1.00 PLN` verified in M0), and ceilings without sending `PUT` unless `dry_run: false`.
2. **Server-Side Kill Switch (`LOKALNIE_ALLOW_LIVE_BIDDING`):** Must strictly equal `'true'` in `process.env` to send any live `PUT /api/offers/biddings/{offerId}`; otherwise fails safely with a `LokalnieError` (`code: 'LIVE_BIDDING_DISABLED'`) even when `dry_run: false`.
3. **Non-Overridable Global Ceiling (`LOKALNIE_MAX_BID_PLN`):** Server-side environment hard limit that tool inputs cannot raise (mitigates prompt injection in untrusted listing descriptions).
4. **Required `max_price_limit_pln` + Integer Grosze Math:** Rejects values with `> 2` decimal places (`Math.abs(v * 100 - Math.round(v * 100)) < 1e-9` + string precision check) and computes `nextBidCents` solely in integer grosze.
5. **`skip_if_winning` defaults to `true`:** Refuses to bid against yourself when `leaderId === currentUserId` (`isWinning === true`).
6. **Optional `idempotency_key` + Zero `PUT` Retries:** Deduplicates repeated calls per session and enforces `maxRetries: 0` on `PUT`.

---

## 6. HTTP Transport, WAF Resilience, SSRF Hardening & Post-v1 Cloud VPS Readiness

- **TLS & Cookie Jar:** `got-scraping` HTTP/2 + Chrome TLS impersonation, per-domain `sessionToken`, persistent `CookieJar` (`_cmuid`, `wdctx`, `_ui_key`), and matched UA/Client-Hints when importing browser cURL/Cookies.
- **Socket Pooling & Pacing:** Singleton `http.Agent` / `https.Agent` (`keepAlive: true`, `maxSockets: 2`, `maxFreeSockets: 2`, `timeout: 60_000`) destroyed on shutdown; serialized request queue (`minRequestIntervalMs >= 350–500 ms` + jitter).
- **Idempotent Retry Policy:** `maxRetries: 2` on `GET` only for `408, 429, 500, 502, 503, 504` (non-WAF) and socket errors (`ECONNRESET, ETIMEDOUT, EAI_AGAIN, ENOTFOUND, ECONNREFUSED, EPIPE`), honoring numeric/date `Retry-After` capped at `10,000 ms`. `POST`/`PUT`/`DELETE` never auto-retry.
- **WAF Circuit Breaker:** Detect `HTTP 403`/`429` and `HTTP 200` `allegrocaptcha` / DataDome interstitials **before** ingesting `Set-Cookie` headers; trip a 5-minute per-domain cooldown (`blockedUntil`) throwing `LokalnieWafError` (`LOKALNIE_WAF_BLOCKED`).
- **SSRF & Size Caps:** Reject non-HTTPS, non-443 ports, embedded credentials, and internal/reserved IPs via `validateResolvedHostIps` + `createSafeDnsLookup`; validate manual redirects (`followRedirect: false`, max `3` hops); enforce `5 MiB` image cap (`Content-Length` + stream byte count) and `10 MiB` text/JSON cap.
- **Post-v1 Cloud VPS & Unattended 24/7 Auto-Login Seams:** `LokalnieHttpClient` accepts optional `ProxyResolver` and `SessionRefreshProvider` hooks so datacenter residential proxy rotation and **automated credential-based login/session renewal** (shared 24/7 headless roadmap across both `allegro-lokalnie-mcp` and `olx-mcp-light`) can be plugged in after v1 without refactoring tools or adapters.

---

## 7. Prototype v0 Post-Mortem Guardrails

| Prototype v0 Pitfall | Day-1 Prevention in `allegro-lokalnie-mcp` |
| :--- | :--- |
| Regex HTML scraping failed on nested tags, escaped JSON `'`, non-`<li>` params, EU/US thousands, and `zł\b` | Use `cheerio` DOM parser + `JSON.parse` on attribute strings, tested against real sanitized HTML fixtures in `tests/fixtures/`. |
| Assumed 20 items/page instead of 60 | Hardcode `PAGE_SIZE = 60`, compute `page = Math.floor(offset / 60) + 1`, slice at `offset % 60`. |
| Auction math: 0-bid `+100` bug, `Math.floor` `<1s` bug, missing Polish plurals, stale pre-enrichment filters, `>2` decimal floats | Verify bid-step table in M0, `isEnded = (endMs - nowMs) <= 0`, full Polish plural regexes, post-enrichment re-filtering, integer grosze validation. |
| Substring keyword filter (`"box"` matched `"Xbox"`, `"uszkodzony"` matched `"nieuszkodzony"`) | Token/word-boundary matching after `foldDiacritics()` (without `\b` around non-ASCII letters). |
| Auth/error traps: raw `_ui_key` as authed, swallowed auth/WAF errors, expired `auth.json` beating env var, unlocked storage, thread vs offer UUID confusion | Verify `current_user.id` / `/konto/*`, propagate `LokalnieAuthError`/`LokalnieWafError`, env-var precedence, async locks, explicit ID fields (`listing_id` vs `search_id`). |
| Circular `server <-> health.tools` imports & wall-clock test dates | Leaf `src/config/tool-mode.ts` + `src/version.ts`; inject `nowMs` clock in unit tests; `LruCache` uses `>=` for `0 ms` expiry. |

---

## 8. 4-Tier Test Architecture, Quality Gates & Token Budgets

All automated Vitest tests run offline and sub-second using mocked `HttpRequester`, sanitized Milestone 0 fixtures (`tests/fixtures/`), and `InMemoryTransport` (executed on Windows PowerShell via `npm.cmd` / `npx.cmd` with uppercase drive root in `package.json` `test` script):

- **Tier 1 (Happy Paths & Fixtures):** `cheerio` parsing on real 60-card SSR pages (`snake_case` navigation), LD+JSON + island extraction, multi-query batching & deduplication (`${domain}:${id}`), currency conversion, auction sweeps, dual-path `get_bidding_status`, dry-run `place_bid`.
- **Tier 2 (Boundaries & Diacritics):** `offset % 60` pagination boundaries, `< 1 s` remaining vs ended auctions, diacritic-folded word-boundary matching (`"box"` vs `"Xbox"`, `"uszkodzony"` vs `"nieuszkodzony"`, Unicode `ł`), integer grosze precision, `0 ms` `LruCache` expiry, null/missing islands.
- **Tier 3 (Mandatory OLX-Parity Gate Suites):**
  - `code-quality.test.ts`: TypeScript AST scan banning runtime `var` in `src/**/*.ts` and `dist/index.js`, `LruCache` & `LokalnieError.toJSON()` invariants, and `node >=24.0.0` + version sync across `package.json`, `Dockerfile`, `.github/workflows/ci.yml`, and `README.md`.
  - `security-hardening.test.ts`: SSRF host/scheme/port/credential rejection (`INVALID_LISTING_URL`), `<= 3` manual redirects, CSRF & auth lock isolation, proxy password redaction, `LOKALNIE_SESSION_COOKIE` overriding expired `auth.json`, case-insensitive `isDirectExecution()`, and `place_bid` kill-switch/ceiling tests.
  - `concurrency-idempotency.test.ts`: Parametric `POST`/`PUT`/`DELETE` zero-retry verification across all transient errors, `GET` non-WAF retries, and local HTTP server verification of `peakConnections <= maxSockets` (`2`) + zero orphaned sockets.
  - `composability.test.ts`: `platform: 'allegro_lokalnie'` + `<TDomain>` generics, `normalizeToolPrefix`, `server.registerTool()` annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), and atomic rollback when mounting onto a shared host `McpServer`.
- **Tier 4 (Integration & Live E2E Verification):**
  - `InMemoryTransport` client/server tests covering `--tool-mode basic` (`4` tools) and `--tool-mode full` (`20` tools).
  - Live E2E pass logged in `docs/private/E2E_MCP_TOOL_TEST_REPORT.md` targeting OLX token baselines (`search_listings_basic` **~116 tok/listing** vs `search_listings` **~873 tok/listing** = **>= 80% savings**, `get_listing_details` ~664 tok).

---

## 9. Detailed Milestone Execution Plan (`M0`–`M9`)

### Milestone 0: Live Probing, WAF Longevity & Sanitized Fixture Capture *(DONE — 2026-11-24)*
- **Phase 0A — Zero-Auth Public Probes & Fixture Capture (`DONE`):**
  - Probed 2-segment leaf categories (`karty-graficzne-260019`, `procesory-257222`, `laptopy-491`), confirmed `sort=startingTime-asc` is ignored, captured anonymous `buy_now`/`classified`/0-bid/active-bid `/oferta/<slug>` HTML, and verified `GET /api/similar_offers`, `POST /api/additionaldata/offers`, `POST /mobile_api`, and `GET /uzytkownik/polo08` (`11` sanitized fixtures saved).
- **Phase 0B — Authenticated Tier B Read-Only Probes (`DONE`):**
  - Verified `GET /api/offers/biddings/{offerId}` across 4 price brackets, `data-offer-bidding` on authenticated `/oferta/<slug>`, `minimalOverbidCents = 100` (`offer.js`), `/konto/oferty/licytuje` (catching `/licytacje` `404`), `/konto/oferty/obserwowane`, `/konto/oferty/kupione`, `/konto/wyszukiwania/obserwowane`, and GraphQL `setFollowing` / `unfollowSearch` / REST `/follow` (`7` additional sanitized fixtures saved).
- **Phase 0C — Paced WAF Longevity & Phase 2 Recon (`DONE`):**
  - Verified 3-page authenticated GPU auction sweep (`200 OK`, `0` challenges) and documented `/wiadomosci` Phoenix LiveView + `wss://websockets.allegrolokalnie.pl:443` architecture (`MILESTONE_0A_PROBE_REPORT.md` & `MILESTONE_0B_0C_PROBE_REPORT.md`).

### Milestone 1: Project Scaffold, `AGENTS.md`, Leaf Config, Types, Errors & Utilities
- Author `AGENTS.md`, `package.json`, `tsconfig.json`, `tsup.config.ts`, `vitest.config.ts`, `src/version.ts`, `src/config/*`, `src/types/*`, `src/http/errors.ts`, `src/utils/*`.
- Exit Gate: `npm.cmd run typecheck` passes cleanly; independent auditor confirms zero circular imports and zero `var` declarations.

### Milestone 2: HTTP Transport, CookieJar, WAF Circuit Breaker & 4-Tool Auth Layer
- Implement `LokalnieHttpClient`, `CookieJar`, SSRF/DNS protection, `AuthStorage`, `AuthManager`, and `src/tools/auth.tools.ts` (`login_start`, `login_complete`, `get_auth_status`, `logout`).
- Exit Gate: Unit tests for CookieJar locking, `LOKALNIE_SESSION_COOKIE` precedence, WAF pre-ingestion check, and auth tools pass; independent audit pass.

### Milestone 3: `cheerio` SSR Parsers, Search Adapter & 6 Zero-Auth Search Tools
- Implement `listing.parser.ts`, `offer.parser.ts`, `LokalnieAdapter`, and `search.tools.ts` (`search_listings_basic`, `search_listings`, `get_listing_details`, `get_seller_listings`, `get_similar_listings`, `suggest_locations_and_categories`).
- Exit Gate: Fixture-backed parser tests, diacritic word-boundary filter tests, and currency post-filter tests pass; independent audit pass.

### Milestone 4: Auctions & Guarded Bidding Engine
- Implement `AuctionsService` and `auctions.tools.ts` (`discover_ending_auctions`, dual-path `get_bidding_status`, 6-guardrail `place_bid`, `list_my_bids`).
- Exit Gate: Deterministic clock (`nowMs`) tests, grosze arithmetic tests, and all 6 `place_bid` safety checks pass; independent audit pass.

### Milestone 5: Authenticated Favorites & Saved Searches
- Implement `account.parser.ts`, `FavoritesService`, and `favorites.tools.ts` (`list_favorites`, `add_favorite`, `remove_favorite`, `list_saved_searches`, `remove_saved_search`).
- Exit Gate: Fixture-backed parser + GraphQL/REST service unit tests pass; independent audit pass.

### Milestone 6: Diagnostics, Composable Server Factory, Strict CLI & Shutdown
- Implement `health.tools.ts` (`check_health`), `server.ts` (`createLokalnieMcpServer`), `src/index.ts` CLI/entrypoint, and `tsup.config.ts` bundle modernization.
- Exit Gate: `npm.cmd run build`, CLI flag validation, signal shutdown, and atomic collision rollback verified; independent audit pass.

### Milestone 7: 4-Tier Testing & Mandatory OLX-Parity Quality Gates
- Complete Tier 1–4 suites including `code-quality.test.ts`, `security-hardening.test.ts`, `concurrency-idempotency.test.ts`, `composability.test.ts`, challenger stress suites, and `tests/integration/mcp-server.test.ts` (`basic` 4 tools + `full` 20 tools).
- Exit Gate: 100% deterministic offline Vitest pass, zero warnings, independent challenger + reviewer sign-off.

### Milestone 8: Docker, CI, Public Documentation & Git/GitHub Setup
- Author multi-stage Alpine `Dockerfile` (`node:24-alpine`, non-root, `HEALTHCHECK`), `.github/workflows/ci.yml` (`Node 24.x`/`26.x`, Windows + Ubuntu + Docker stdio smoke test), `README.md`, `LICENSE`, `docs/CONTRIBUTING.md`, `docs/SECURITY.md`, `docs/installation.md`, `docs/test-infrastructure.md`, verify `npm.cmd pack --dry-run`, and initialize Git/GitHub upon user confirmation.
- Exit Gate: Version/engine parity passes `code-quality.test.ts`; Docker smoke test & CI green.

### Milestone 9: Live E2E Verification Report & v1.0.0 Release Gate
- Run clean-state live E2E tool matrix (read-only + user-approved safe write checks), measure per-tool token budgets vs OLX baselines in `docs/private/E2E_MCP_TOOL_TEST_REPORT.md`, and complete final release gate.

# Project: `allegro-lokalnie-mcp` — Production Architecture & Delivery Plan

**Status:** Milestones 0–9 Complete — Verified & Ready for GitHub Release  
**Benchmark Reference:** [`olx-mcp-light`](https://github.com/Eithoo/olx-mcp-light)  
**Target Runtime:** Node.js `>=24.0.0`, ESM TypeScript, zero-browser (`got-scraping` + `node-html-parser`)

---

## 1. Architecture Overview & System Layers

`allegro-lokalnie-mcp` is an ultra-lightweight, zero-browser Model Context Protocol (MCP) server **and** importable Node.js/TypeScript library (`src/index.ts` barrel + `package.json` `"exports"` map) for `allegrolokalnie.pl`. Designed for 24/7 headless Linux servers (residential IP + optional `LOKALNIE_PROXY_URL`) and multi-platform composition alongside OLX (`olx-mcp-light`), Vinted, and a 4th marketplace, it delivers structured search, auction discovery, watchlist management, and guarded bidding without Playwright or Chromium.

### System Layers (Strictly Acyclic Dependency Graph)

1. **Tool Layer (`src/tools/`)**:
   - Modules: `search.tools.ts`, `auctions.tools.ts`, `auth.tools.ts`, `favorites.tools.ts`, `health.tools.ts`, and `response.ts`.
   - Every tool is registered via `server.registerTool(name, { title, description, inputSchema, annotations }, handler)` (never deprecated `server.tool()`), with explicit MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and `toolPrefix` support (`normalizeToolPrefix`).
   - Messaging tools (`list_messages`, `read_thread`, `send_message`) are explicitly deferred to **Phase 2**.
2. **Parsers, Adapters & Services Layer (`src/parsers/`, `src/adapters/`, `src/features/`)**:
   - `node-html-parser` DOM parsers (`listing.parser.ts`, `offer.parser.ts`, `account.parser.ts`) strictly isolated from HTTP transport and verified against PII-sanitized real HTML fixtures in `tests/fixtures/`.
   - `LokalnieAdapter` (`src/adapters/lokalnie.ts`) translating domain queries into `/oferty`, `/oferta/{slug}`, `/uzytkownik/{username}`, `POST /api/additionaldata/offers`, `GET /api/similar_offers`, and `POST /mobile_api` GraphQL.
   - `AuctionsService` (`src/features/auctions.ts`) for searchless ending-auction sweeps, dual-path bidding status (anonymous SSR fallback + authenticated JSON upgrade), 6-guardrail `place_bid` (`minimalOverbidCents = 100`), and `/konto/oferty/licytuje` tracking.
   - `FavoritesService` (`src/features/favorites.ts`) for observed offers and saved searches via `/konto/*` SSR + `/mobile_api` GraphQL (+ REST fallback).
3. **Auth & Session Layer (`src/auth/`)**:
   - `CookieJar` (`cookie-jar.ts`): manages `_cmuid`, `wdctx`, and `_ui_key` under an async concurrency lock, verifying responses are not WAF/captcha challenges *before* ingesting `Set-Cookie` headers.
   - `AuthStorage` (`storage.ts`): persists session state atomically with `0o600` file permissions inside a `0o700` directory (`~/.allegro-lokalnie/auth.json` or `LOKALNIE_AUTH_PATH`), serialized via async write locks. `LOKALNIE_SESSION_COOKIE` env-var injection takes precedence so expired `auth.json` never overrides a fresh env cookie.
   - `AuthManager` (`manager.ts`): orchestrates `login_start`, `login_complete` (accepting `_ui_key`, `Cookie` header, DevTools `cURL`, or OAuth callback URL), `get_auth_status`, and `logout`. **Never** treats raw `_ui_key` cookie presence alone as authenticated; always verifies non-null `data-config.current_user.id` or non-redirecting `/konto/*` state.
4. **HTTP Transport & Proxy Layer (`src/http/`)**:
   - `LokalnieHttpClient` (`client.ts`): wraps `got-scraping` with HTTP/2 + Chrome TLS fingerprint impersonation and per-domain `sessionToken` pinning.
   - Connection pooling via singleton `http.Agent` + `https.Agent` (`keepAlive: true`, `maxSockets: 2`, `maxFreeSockets: 2`, `timeout: 60_000`) torn down cleanly on `destroy()` / `close()`.
   - Serialized jittered request pacing queue (`minRequestIntervalMs = 900 ms` + `0–300 ms` jitter, `maxRequestsPerMinute = 20`).
   - Idempotent retry policy: auto-retries (`maxRetries: 2`) **ONLY on `GET`** for transient statuses (`408, 429, 500, 502, 503, 504` when not WAF-challenged) and transient socket errors (`ECONNRESET, ETIMEDOUT, EAI_AGAIN, ENOTFOUND, ECONNREFUSED, EPIPE`), honoring `Retry-After` headers with exponential backoff + jitter capped at `10,000 ms`. **Zero auto-retries on `POST`, `PUT`, or `DELETE`**.
   - Bounded downloads (`5 MiB` default image cap in `fetchImageAsBase64`, `10 MiB` default text/JSON response cap), strict HTTPS `allegrolokalnie.pl` / CDN SSRF checks + public-IP DNS checks (`createSafeDnsLookup` + `validateResolvedHostIps`) + manual redirect loop capped at `<= 3` hops.
   - Per-domain 5-minute **WAF circuit-breaker cooldown** (`LOKALNIE_WAF_BLOCKED`) triggered on `403`/`429` or `HTTP 200` `allegrocaptcha`/DataDome interstitials.
   - Clean `ProxyResolver` and `SessionRefreshProvider` extension interfaces to support post-v1 Cloud VPS hosting (residential proxy rotation + unattended cookie refresh).
   - Structured error hierarchy in `errors.ts` (`LokalnieError`, `LokalnieApiError`, `LokalnieAuthError`, `LokalnieWafError`).
5. **Leaf Config, Domain Types & Utilities (`src/config/`, `src/types/`, `src/utils/`, `src/version.ts`)**:
   - Leaf modules (`tool-mode.ts`, `domains.ts`, `categories.ts`, `version.ts`) eliminating circular imports (`server.ts <-> health.tools.ts`).
   - `platform: 'allegro_lokalnie'` discriminator + `<TDomain extends string = LokalnieDomain>` generics across normalized types (`src/types/domain.ts`, `src/types/api.ts`).
   - `formatters.ts`: `foldDiacritics()`, token/word-boundary keyword matching (safe with Unicode `ł`), Polish bidder plurals, integer grosze arithmetic, `normalizeItemCondition()` (`new | used | damaged | very_good`), `sortListingItems()`, UUID/slug/URL parser.
   - `currency.ts`: exact post-conversion filtering so `Math.ceil` upstream bounds never leak over-budget listings.
   - `lru-cache.ts`: `0 ms` TTL entries expire immediately using `>=` timestamp comparison.
   - `logger.ts`: writes strictly to `stderr` (`stdout` reserved for MCP JSON-RPC frames) and redacts proxy credentials, cookies, and session tokens.
6. **DI Server Factory & CLI (`src/server.ts`, `src/index.ts`)**:
   - `createLokalnieMcpServer({ server?, toolPrefix?, toolMode?, httpClientConfig?, authFilePath? })` with Proxy-based atomic rollback on tool registration name collision.
   - Strict CLI (`--help`, `--version`, `--check-health`, `--probe-network`, `--tool-mode <basic|full>`, `--domain`, `--debug`), `isDirectExecution()` via `fs.realpathSync` + `path.basename` (handling `.cmd`/`.ps1` shims), and re-entrant `SIGINT` / `SIGTERM` / `server.server.onclose` shutdown.

---

## 2. Development & Verification Workflow Policy

*(Mirrored into `AGENTS.md` in Milestone 1 so every session preserves these rules across context-window compactions.)*

- **Model Tiering (Right Model for the Job):** Reserve stronger reasoning models for architecture, milestone planning, tricky design trade-offs, and final review gates. Delegate routine implementation, exploration, fixture capture, and test authoring to faster/higher-limit models in subagents.
- **Heavy Subagent & Post-Change Verification Rule:** Lean heavily on subagents across every task, and **always run an independent verification/audit subagent after every meaningful change** (not only at milestone end), following the `/teamwork` **Explorer -> Architect -> Implementer -> Auditor/Challenger -> Reviewer** loop.
- **Golden Paths Over Shortcuts:** Use `node-html-parser` DOM parsing against real sanitized HTML fixtures (never brittle regex HTML scrapers), `server.registerTool()` with annotations, zero runtime `var` declarations (enforced via TypeScript AST tests), and deterministic offline test suites (`HttpRequester` mocks + `InMemoryTransport`).
- **Safe Write-Testing Rule:** Never send unsolicited test messages or real bids to random sellers. Initial auth probes are strictly read-only; any live write test (e.g., favorite toggle or dry-run/user-approved bid) must be proposed first and executed only after explicit user confirmation.
- **Git & GitHub Timing:** Do **not** run `git init` until the user confirms readiness (when the basic working MCP is ready). Once initialized, isolate features/fixes on topic branches with PRs, bundle docs with their PR, and pass all CI & reviewer gates before merging.

---

## 3. Locked Decisions (`/grill-me`, 2026-11-24)

| # | Decision | Locked Contract |
| :--- | :--- | :--- |
| 1 | **4-MCP Meta-Architecture** | Standalone MCP with identical core tool names & normalized schemas **and** clean Node/TS library exports (`src/index.ts` + `"exports"`). |
| 2 | **v1 Messaging Scope** | Defer Messaging (`/wiadomosci` Phoenix Channels WebSocket) to **Phase 2**; capture `/wiadomosci` handshake/frames in M0 as recon only. |
| 3 | **`--tool-mode` Profiles** | `basic` exposes **4 zero-auth read-only tools** (`search_listings_basic`, `get_listing_details`, `discover_ending_auctions`, `get_bidding_status`); `full` exposes all **20 v1 HTTP/SSR/GraphQL tools**. |
| 4 | **Auth Tool Surface** | Exact 4-tool OLX parity (`login_start`, `login_complete`, `get_auth_status`, `logout`), accepting `_ui_key`, `Cookie`, `cURL`, or callback URL + `LOKALNIE_SESSION_COOKIE` env var (no `set_session` tool). |
| 5 | **`place_bid` Guardrails** | 6-layer defense-in-depth: `dry_run: true` default, `LOKALNIE_ALLOW_LIVE_BIDDING=true` env switch, `LOKALNIE_MAX_BID_PLN` global ceiling, required `max_price_limit_pln` + integer grosze (`<= 2` decimals), `skip_if_winning: true` default, optional `idempotency_key`. |
| 6 | **Hosting & Cloud VPS Readiness** | Home Linux server (residential IP) + optional `LOKALNIE_PROXY_URL` + WAF cooldown in v1; `ProxyResolver` / `SessionRefreshProvider` interfaces ready for post-v1 Cloud VPS proxy rotation & cookie refresh. |
| 7 | **HTML Parsing** | `node-html-parser` CSS selector DOM parser backed by sanitized real HTML fixtures in `tests/fixtures/`. |
| 8 | **v1 Tool Scope** | All **20 HTTP/SSR/GraphQL tools** (1 diagnostics, 6 search/browse, 4 auth, 5 favorites/saved-searches, 4 auctions/bidding). |
| 9 | **Search Filters & Sort Alignment** | Default `source="lokalnie"`, support OLX `new \| used \| damaged` + Allegro `very_good`, and (since live `<select name="sort">` confirmed no native ending-soon sort exists) probe undocumented `sort=startingTime-asc` / narrow-category 60-item sweeps in M0 for `discover_ending_auctions`. |

---

## 4. Feature Inventory

| # | Feature | Description | Milestone |
| :--- | :--- | :--- | :--- |
| 0 | Empirical Probing & Fixtures | Probe public Tier A & authed Tier B endpoints, `/wiadomosci` recon, WAF longevity, and save PII-sanitized fixtures in `tests/fixtures/` | M0 |
| 1 | Project Scaffold & Leaf Config | Initialize `package.json`, `tsconfig.json`, `tsup.config.ts`, `vitest.config.ts`, `AGENTS.md`, `src/version.ts`, `src/config/*` | M1 |
| 2 | Cross-MCP Types & Errors | Implement `<TDomain>` domain contracts (`src/types/domain.ts`, `api.ts`) and `LokalnieError` hierarchy (`src/http/errors.ts`) | M1 |
| 3 | Formatters, Currency & Cache | Word-boundary `foldDiacritics` keyword filtering, integer grosze math, Polish bidder plurals, `currency.ts`, `LruCache` (`>=` 0ms expiry), `logger.ts` | M1 |
| 4 | Resilient HTTP & CookieJar | `got-scraping` client, `maxSockets: 2` pooling + `destroy()`, jittered queue, GET-only retries, `5 MiB` cap, SSRF/DNS guard, WAF circuit breaker, VPS seams | M2 |
| 5 | 4-Tool Auth & Session Store | `AuthStorage` (`0o600`/`0o700`), `LOKALNIE_SESSION_COOKIE` precedence, `login_start`/`login_complete`/`get_auth_status`/`logout`, `current_user.id` check | M2 |
| 6 | `node-html-parser` SSR Parsers | Isolated DOM/JSON-island parsers for `/oferty` (60/page, `snake_case` nav), `/oferta/{slug}`, `/uzytkownik/{username}`, and `/konto/*` | M3 |
| 7 | Search & Browse Adapter + 6 Tools | `LokalnieAdapter` + `search_listings_basic`, `search_listings`, `get_listing_details`, `get_seller_listings`, `get_similar_listings`, `suggest_locations_and_categories` | M3 |
| 8 | Auctions & Guarded Bidding (4 Tools) | `AuctionsService` + `discover_ending_auctions`, dual-path `get_bidding_status`, 6-guardrail `place_bid`, `list_my_bids` | M4 |
| 9 | Favorites & Saved Searches (5 Tools) | `FavoritesService` + `list_favorites`, `add_favorite`, `remove_favorite`, `list_saved_searches`, `remove_saved_search` | M5 |
| 10 | Diagnostics, DI Server & Strict CLI | `check_health`, `createLokalnieMcpServer({ server, toolPrefix })` atomic registration, CLI flags, `isDirectExecution()`, signal shutdown | M6 |
| 11 | 4-Tier & OLX-Parity Gate Suites | Unit/fixture tests + `code-quality`, `security-hardening`, `concurrency-idempotency`, `composability`, stress & `InMemoryTransport` tests | M7 |
| 12 | Docker, CI, Docs & Git Setup | Multi-stage Alpine `Dockerfile`, `.github/workflows/ci.yml`, `README.md`, `docs/*`, `git init` + GitHub repo setup | M8 |
| 13 | Live E2E Report & v1.0.0 Gate | Live 20-tool verification & token footprint report in `docs/private/E2E_MCP_TOOL_TEST_REPORT.md` + release readiness sign-off | M9 |
| 14 | Phase 2 Messaging | Phoenix Channels WebSocket client (`/wiadomosci`) + `list_messages`, `read_thread`, `send_message` | Phase 2 |
| 15 | Post-v1 Cloud VPS Hosting Pack | Residential proxy pool rotation (`ProxyResolver`) for datacenter VPS hosting | Post-v1 |
| 16 | Unattended 24/7 Auto-Login | Automated headless credential-based login & session renewal (`SessionRefreshProvider` / encrypted credential store) shared across `allegro-lokalnie-mcp` and `olx-mcp-light` | Post-v1 |

---

## 5. Milestones

| # | Name | Scope | Dependencies | Status |
|---|---|---|---|---|
| M0 | Live Probing, WAF Longevity & Fixtures | Verify public SSR auction state, `discover_ending_auctions` sweep strategy, `GET /api/similar_offers`, authed Tier B `/api/offers/biddings/{id}` + `/konto/*` + GraphQL, `/wiadomosci` recon, WAF pacing, and save sanitized `tests/fixtures/` | none | DONE |
| M1 | Scaffold, Types, Errors & Core Utilities | Create `AGENTS.md`, build configs, leaf `config/*` + `version.ts`, `types/*`, `http/errors.ts`, `utils/*` | M0 | DONE |
| M2 | HTTP Transport, WAF Breaker & Auth Layer | Build `LokalnieHttpClient`, `CookieJar`, SSRF/DNS protection, `AuthStorage`, `AuthManager`, and 4 auth tools | M1 | DONE |
| M3 | `node-html-parser` Parsers & 6 Search/Browse Tools | Build `listing.parser.ts`, `offer.parser.ts`, `LokalnieAdapter`, and 6 zero-auth search/browse tools (`basic` + `full`) | M2 | DONE |
| M4 | Auctions & Guarded Bidding Engine | Build `AuctionsService`, `discover_ending_auctions`, dual-path `get_bidding_status`, 6-guardrail `place_bid`, and `list_my_bids` | M3 | DONE |
| M5 | Favorites & Saved Searches | Build `account.parser.ts`, `FavoritesService`, and 5 favorites/saved-search tools | M2, M3 | DONE |
| M6 | Diagnostics, Composable Server & CLI | Build `check_health`, `createLokalnieMcpServer({ server, toolPrefix })`, `src/index.ts` CLI & signal shutdown | M3, M4, M5 | DONE |
| M7 | 4-Tier Testing & OLX-Parity Quality Gates | Author & pass Tiers 1–4 including `code-quality`, `security-hardening`, `concurrency-idempotency`, `composability`, challenger stress tests | M6 | DONE |
| M8 | Docker, CI, Public Docs & Git Init | Author `Dockerfile`, `.github/workflows/ci.yml`, `README.md`, `docs/*`, `npm pack --dry-run` check, and initialize private GitHub repo | M7 | DONE |
| M9 | Live E2E Verification & Token Audit | Execute clean-state read-only + dry-run live E2E verification and record token budgets in `docs/private/E2E_MCP_TOOL_TEST_REPORT.md` | M8 | DONE |
| Phase 2 | Messaging (`/wiadomosci`) | Phoenix LiveView/Channels WebSocket messaging (`list_messages`, `read_thread`, `send_message`) | M9 | DEFERRED |
| Post-v1 | Cloud VPS & Unattended 24/7 Auto-Login | Residential proxy rotation (`ProxyResolver`) & automated credential-based login/refresh (`SessionRefreshProvider`, shared roadmap with `olx-mcp-light`) | M9 | ROADMAP |

---

## 6. Core TypeScript Interface Contracts

```typescript
export type LokalniePlatform = 'allegro_lokalnie';
export type LokalnieDomain = 'allegrolokalnie.pl';
export type LokalnieToolMode = 'full' | 'basic';

export interface LokalnieMcpServerOptions {
  httpClientConfig?: LokalnieHttpClientConfig;
  authFilePath?: string;
  toolMode?: LokalnieToolMode;
  server?: McpServer;
  toolPrefix?: string;
}

export interface ProxyResolver {
  resolveProxyUrl(context: { domain: LokalnieDomain; attempt: number }): Promise<string | undefined> | string | undefined;
}

export interface SessionRefreshProvider {
  refreshSession(context: { domain: LokalnieDomain; reason: 'expired' | 'unauthorized' | 'waf' }): Promise<string | undefined>;
}

export interface LokalnieHttpClientConfig {
  timeoutMs?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  minRequestIntervalMs?: number;
  maxSockets?: number;       // default: 2
  maxFreeSockets?: number;   // default: 2
  keepAlive?: boolean;       // default: true
  proxyUrl?: string;
  proxyResolver?: ProxyResolver;
  sessionRefreshProvider?: SessionRefreshProvider;
  wafCooldownMs?: number;    // default: 300_000 (5 min)
  maxResponseBytes?: number; // default: 10 MiB
  maxImageBytes?: number;    // default: 5 MiB
  requester?: HttpRequester;
}

export interface BasicListingSummary<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  domain: TDomain;
  id: string;
  title: string;
  price: string;
  amount: number | null;
  currency: string;
  convertedAmount?: number | null;
  targetCurrency?: string;
  isConverted?: boolean;
  location: string;
  createdAt: string;
  url: string;
  offerType?: 'buy_now' | 'bidding' | 'classified';
  biddersCount?: number;
  endingAt?: string;
  endingInSeconds?: number;
}

export interface NormalizedListingSummary<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  id: string;
  title: string;
  url: string;
  domain: TDomain;
  price: NormalizedPrice;
  location: NormalizedLocation;
  createdAt: string;
  refreshedAt?: string;
  thumbnailUrl?: string;
  photosCount: number;
  isPromoted: boolean;
  isSponsoredSlot?: boolean;
  isBusiness: boolean;
  deliveryAvailable: boolean;
  condition?: 'new' | 'used' | 'damaged' | 'very_good';
  seller?: NormalizedSeller;
  offerType?: 'buy_now' | 'bidding' | 'classified';
  biddersCount?: number;
  endingAt?: string;
  endingInSeconds?: number;
}

export interface NormalizedListingDetails<TDomain extends string = LokalnieDomain>
  extends NormalizedListingSummary<TDomain> {
  description: string;
  photos: string[];
  parameters: NormalizedParameter[];
  categoryId?: number | string;
  status?: string;
  validToTime?: string;
  contactOptions?: NormalizedContactOptions;
  bidding?: NormalizedBiddingStatus<TDomain>;
}

export interface NormalizedBiddingStatus<TDomain extends string = LokalnieDomain> {
  platform: LokalniePlatform;
  domain: TDomain;
  offerId: string;
  slug?: string;
  url?: string;
  source: 'authenticated_api' | 'anonymous_ssr';
  currentPriceCents: number;
  minimalNextBidCents: number;
  bidsCount: number;
  biddersCount: number;
  endDatetime: string;
  remainingSeconds: number;
  isEnded: boolean;
  isAvailable: boolean;
  leaderId?: string | null;
  currentUserHighestBidCents?: number | null;
  isWinning?: boolean | null;
}

export interface PlaceBidParams {
  listingId: string;
  bidAmountPln?: number;
  maxPriceLimitPln: number;
  skipIfWinning?: boolean; // default: true
  dryRun?: boolean;        // default: true
  idempotencyKey?: string;
}

export interface ToolExecutionResult {
  readonly [key: string]: unknown;
  readonly isError?: boolean;
  readonly content: [{ readonly type: 'text'; readonly text: string }, ...Array<
    { readonly type: 'text'; readonly text: string } |
    { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  >];
}
```

---

## 7. Target Repository & Documentation Layout

```text
allegro-lokalnie-mcp/
├── .github/workflows/ci.yml
├── docs/
│   ├── PROJECT.md
│   ├── PROJECT_SPEC_AND_PLAN.md
│   ├── CONTRIBUTING.md
│   ├── SECURITY.md
│   ├── installation.md
│   ├── test-infrastructure.md
│   └── private/                  <-- gitignored internal research & E2E reports
├── src/
│   ├── index.ts                  <-- Public library barrel + CLI entrypoint
│   ├── server.ts                 <-- createLokalnieMcpServer({ server?, toolPrefix? })
│   ├── version.ts                <-- Single-sourced from package.json
│   ├── config/                   <-- Leaf configs (tool-mode, domains, categories)
│   ├── types/                    <-- domain.ts (<TDomain>), api.ts
│   ├── http/                     <-- client.ts, errors.ts, cookie-jar.ts
│   ├── auth/                     <-- storage.ts, manager.ts
│   ├── parsers/                  <-- node-html-parser parsers (listing, offer, account)
│   ├── adapters/                 <-- lokalnie.ts
│   ├── features/                 <-- auctions.ts, favorites.ts
│   ├── tools/                    <-- response.ts, search, auctions, auth, favorites, health
│   └── utils/                    <-- currency.ts, formatters.ts, lru-cache.ts, logger.ts
├── tests/
│   ├── fixtures/                 <-- PII-sanitized real HTML & JSON captures
│   ├── unit/                     <-- Functional, boundary, quality, security, concurrency, composability
│   └── integration/              <-- InMemoryTransport MCP basic (4) & full (20) tests
├── AGENTS.md
├── Dockerfile
├── LICENSE
├── package.json
├── README.md
├── tsconfig.json
├── tsup.config.ts
└── vitest.config.ts
```

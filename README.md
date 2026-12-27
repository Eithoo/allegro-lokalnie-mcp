# allegro-lokalnie-mcp

[![npm version](https://img.shields.io/npm/v/allegro-lokalnie-mcp.svg)](https://www.npmjs.com/package/allegro-lokalnie-mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.Eithoo%2Fallegro--lokalnie--mcp-6f42c1.svg)](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Eithoo/allegro-lokalnie-mcp)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)
[![Node Version](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![Model Context Protocol](https://img.shields.io/badge/MCP-1.23.0-purple.svg)](https://modelcontextprotocol.io/)
[![Zero Browser](https://img.shields.io/badge/Chromium-Zero%20Overhead-success.svg)]()
[![Docker Alpine](https://img.shields.io/badge/GHCR-Alpine%20~55MB%20pull-blue.svg)](https://github.com/Eithoo/allegro-lokalnie-mcp/pkgs/container/allegro-lokalnie-mcp)

> **Ultra-lightweight, zero-browser Model Context Protocol (MCP) server and TypeScript library for Allegro Lokalnie (`allegrolokalnie.pl`).**  
> Built with HTTP/2 Chrome TLS fingerprint impersonation (`got-scraping`), strict `node-html-parser` DOM/JSON-island parsing, zero-auth public search & auction discovery, watchlist management, and 6-layer guarded bidding.  
> Companion marketplace MCP alongside [`olx-mcp-light`](https://github.com/Eithoo/olx-mcp-light) — sharing normalized schemas, `basic`/`full` modes, and multi-MCP programmatic composability.

---

## ⚡ Overview & Architecture Highlights

Driving Playwright or Puppeteer against marketplace portals eats 300–600+ MB of RAM, pulls >1 GB of Chromium binaries, and stalls simple queries behind multi-second browser hydration.

**`allegro-lokalnie-mcp`** runs cleanly on native Node.js (`>=24.0.0`) with zero browser dependencies. It combines TLS-impersonated HTTP/2 requests (`got-scraping`), a persistent `CookieJar`, `node-html-parser` Phoenix SSR/React-island extractors, internal REST endpoints, and `/mobile_api` GraphQL operations:

| Metric / Capability | Headless Browser Automation | `allegro-lokalnie-mcp` |
| :--- | :--- | :--- |
| **Runtime Footprint** | ~300–650 MB RSS, ~1+ GB Chromium | **Zero browser (~35 MB heap / ~102 MB RSS, instant stdio startup)** |
| **Query Latency** | 2–12 s per browser navigation | **~340–670 ms warm HTTP/2 SSR & JSON calls** |
| **Zero-Auth Public Guarantee** | Often login-walled or brittle | **10 read-only tools & all 4 `basic` tools work with zero login** |
| **Context Window Profiles** | Unbounded schemas | **`basic` (`4` tools, ~1,520 tok) or `full` (`20` tools, ~5,265 tok)** |
| **Auctions & Bidding** | Raw brittle clicks | **`discover_ending_auctions` sweep + 6-layer guarded `place_bid`** |
| **Library Composability** | Standalone only | **Single-server or host-composed (`createLokalnieMcpServer`)** |

<details>
<summary>View source architecture tree (<code>src/</code>)</summary>

```text
src/
├── config/
│   ├── categories.ts     # Verified 2-segment canonical category presets & path guards
│   ├── domains.ts        # Domain configuration & normalization (allegrolokalnie.pl)
│   └── tool-mode.ts      # Leaf basic (4) vs full (20) tool profile resolver
├── types/
│   ├── api.ts            # Verified wire schemas for SSR JSON islands, REST & GraphQL
│   └── domain.ts         # Cross-MCP normalized listing, auction, bid & account models
├── http/
│   ├── client.ts         # HTTP/2 TLS client, per-host pacing/RPM, SSRF/DNS & adaptive WAF breaker
│   ├── cookie-jar.ts     # Scoped _ui_key / _cmuid / wdctx cookie jar & cURL parser
│   └── errors.ts         # Structured error hierarchy with inline credential redaction
├── auth/
│   ├── alerts.ts         # SSRF-safe, rate-limited session lifecycle webhook notifier
│   ├── manager.ts        # Session verification (current_user.id), mtime reload, keep-alive & retry
│   ├── refresh-providers.ts # shell:false execFile refresh hook (LOKALNIE_AUTH_REFRESH_CMD)
│   └── storage.ts        # Atomic 0600 auth.json store in ~/.allegro-lokalnie/auth.json
├── parsers/
│   ├── account.parser.ts # /konto/oferty/{obserwowane,licytuje,kupione} & saved searches
│   ├── listing.parser.ts # 60-card SSR search & seller profile parser (LD+JSON + DOM)
│   └── offer.parser.ts   # /oferta/<slug> islands + anonymous SSR auction state fallback
├── adapters/
│   └── lokalnie.ts       # Search, UUID->slug resolver, seller, similar offers & image cap
├── features/
│   ├── auctions.ts       # Ending-soon category sweep, dual bidding status & 6-layer placeBid
│   └── favorites.ts      # Watchlist & saved searches via GraphQL + REST fallback
├── tools/
│   ├── auctions.tools.ts # discover_ending_auctions, get_bidding_status, place_bid, list_my_bids
│   ├── auth.tools.ts     # login_start, login_complete, get_auth_status (with autoRefresh), logout
│   ├── favorites.tools.ts# list_favorites, add_favorite, remove_favorite, list/remove saved searches
│   ├── health.tools.ts   # check_health diagnostics, masked proxy/webhook, WAF/rateLimit & 3s probe
│   ├── response.ts       # Standard MCP result wrapper & content blocks
│   └── search.tools.ts   # search_listings_basic, search_listings, details, seller, similar, suggest
├── utils/                # Diacritic-folding keyword guards, grosze math, currency & LRU cache
├── server.ts             # Composable MCP factory with Proxy atomic rollback
├── version.ts            # Single-source version loader from package.json
└── index.ts              # Public ES module exports & strict CLI stdio entrypoint
```

</details>

---

## 🧰 Complete Tool Catalog (`4` Basic / `20` Full)

All **10 public tools** work immediately without logging in; use the default `full` profile (`20` tools) or `--tool-mode basic` (`LOKALNIE_TOOL_MODE=basic`) for `4` zero-auth monitoring tools.

### 🌐 Public Tools — No Login Required (Default)

| Tool | `basic` | Purpose |
| :--- | :---: | :--- |
| `search_listings_basic` | Yes | Token-efficient C2C search (`source="lokalnie"` default, `queries[]` batching, currency conversion) |
| `search_listings` | — | Full filtering (`condition`, `distance_km`, `exclude_promoted`, `title_only`, details & base64 images) |
| `get_listing_details` | Yes | Complete offer details by UUID, slug, or URL (description, specs, delivery, photos & SSR bidding) |
| `get_seller_listings` | — | Seller storefront (`/uzytkownik/<handle>`, safe `Client%3A...` encoding & B2C `CompanyDetails`) |
| `get_similar_listings` | — | Related offers from `GET /api/similar_offers` |
| `suggest_locations_and_categories` | — | City slugs (`citiesSuggestions`) & category search autocomplete (`searchSuggestions`) |
| `discover_ending_auctions` | Yes | Sweeps narrow 2-segment leaf categories (`typ=licytacja`) & sorts active auctions soonest first |
| `get_bidding_status`* | Yes | Anonymous SSR countdown & `+1.00 PLN` min bid; upgrades to `/api/offers/biddings/{id}` when authed |
| `check_health` | — | Server health, Node runtime, masked proxy URL, WAF & rate-limit status, optional 3s probe |
| `get_auth_status` | — | Non-secret session status (`env` / `stored` / `none`) + optional remote check |

*\*`get_bidding_status` uses anonymous SSR HTML fallback (`anonymous_ssr`) by default and automatically enriches via `GET /api/offers/biddings/{id}` (`authenticated_api`) when logged in. `get_auth_status` (`src/tools/auth.tools.ts`) and `check_health` (`src/tools/health.tools.ts`) also report non-secret `autoRefresh` telemetry (configured refresh mode, cooldown state, masked webhook status, keep-alive state, and manual-intervention flags).*

### 🔐 Account Tools — Login Required

Requires an authenticated `_ui_key` session (`login_complete` or `LOKALNIE_SESSION_COOKIE`):

| Tool | `basic` | Purpose |
| :--- | :---: | :--- |
| `list_favorites` | — | Observed listings from `/konto/oferty/obserwowane` |
| `add_favorite` | — | Follow offer (`setFollowing` GraphQL mutation + REST fallback) |
| `remove_favorite` | — | Unfollow offer (`setFollowing` / `PUT /api/offers/{id}/follow`) |
| `list_saved_searches` | — | Saved search alerts from `/konto/wyszukiwania/obserwowane` |
| `remove_saved_search` | — | Unfollow saved search via GraphQL `unfollowSearch` |
| `list_my_bids` | — | Active auction bids (`/konto/oferty/licytuje`) and won purchases (`/konto/oferty/kupione`) |
| `place_bid` | — | 6-layer guarded bid engine (`dry_run: true` default) |

### 🔑 Session Setup Tools (Optional — Only Needed for Account Tools)

| Tool | `basic` | Purpose |
| :--- | :---: | :--- |
| `login_start` | — | OAuth URL + browser `_ui_key` / `Cookie` / `cURL` import guide |
| `login_complete` | — | Verifies session via `current_user.id` and saves `0600` credentials |
| `logout` | — | Clears in-memory jar and saved session for domain |

---

## 🛡️ Guarded Auction Bidding (`place_bid`)

Live spending actions are protected by 6 independent safety layers (`dry_run` defaults to `true`):

1. **Integer Grosze Precision:** Rejects `> 2` decimal places, `0`, or negative amounts via `plnToGrosze`.
2. **Verified Live Auth + CSRF:** Enforces an active `current_user.id` session + valid `X-CSRF-Token`.
3. **Live Offer Checks:** Refetches live auction state and blocks non-bidding offers, seller's own offers, ended auctions (`endMs - nowMs <= 0`), and unavailable listings.
4. **No Self-Outbidding:** `skip_if_winning` defaults to `true`.
5. **Hard Budget Ceilings:** Validates `+100` grosze (`+1.00 PLN`) minimal step (or current price on 0-bid listings), caller `max_price_limit_pln`, and non-overridable server `LOKALNIE_MAX_BID_PLN`.
6. **Dual Opt-In & Deduplication:** `dry_run: true` by default; `dry_run: false` requires explicit `LOKALNIE_ALLOW_LIVE_BIDDING=true`, issues zero retries on `PUT`, and deduplicates concurrent/repeat `idempotency_key` calls.

---

## 🚦 WAF Resilience & Batched Search

- **Per-host pacing & rolling 60s window:** Requests are serialized per hostname (`LOKALNIE_MIN_REQUEST_INTERVAL_MS=900` + `0–300 ms` jitter, `LOKALNIE_MAX_REQUESTS_PER_MINUTE=20`), isolating CDN photo downloads (`a.allegroimg.com`) from SSR HTML traffic (`allegrolokalnie.pl`). Queued requests re-check the WAF breaker before dispatch so parallel callers fast-fail cleanly without hitting upstream.
- **Adaptive WAF cooldown & diagnostics:** Upstream challenges (`allegrocaptcha`, `datadome`, `captcha-delivery`, `403`/`429`) honor clamped `Retry-After` headers (`5s–600s`) or escalate `30s -> 120s -> 300s` (capped by `LOKALNIE_WAF_COOLDOWN_MS`), attach non-secret metadata (`source`, `marker`, `retryAfterSource`, `strikeCount`, `usedSessionCookies`) to `LOKALNIE_WAF_BLOCKED`, surface `wafStatus` + `rateLimit` in `check_health`, and recover automatically on a clean `200` response (or `check_health({ probe_network: true })`).
- **Partial preservation, fair batching & filtered counts:** Mid-batch, mid-pagination, mid-enrichment, and mid-sweep WAF trips return already-collected results with `partial: true`, `completedQueries`, `failedQuery`, `skippedQueries`, and `wafError`. Multi-query batches interleave round-robin, support `per_query_limit` (1–50), emit per-subquery `queryBreakdown`, and report post-filter `totalCount` alongside `upstreamTotalCount` and `totalCountScope` (`"filtered_exact"` or `"filtered_window"`).
- **Batching best practices:** Avoid firing multiple batched `search_listings` / `search_listings_basic` calls in parallel against SSR targets — prefer a single `queries[]` call or sequential calls, and pair `per_query_limit` with `title_only: true` when mixing broad and niche queries.

---

## 📊 Context Window & Live E2E Token Footprint

Measured directly against live `allegrolokalnie.pl` (`dist/index.js`, `Node v24.18.0`):

| Profile / Call | Size (Chars) | Est. Tokens (`chars / 4`) | Notes |
| :--- | :---: | :---: | :--- |
| **`basic` schema (`4` tools)** | `6,081` | **~1,520 tokens** | Minimal read-only monitoring surface (`LOKALNIE_TOOL_MODE=basic`) |
| **`full` schema (`20` tools)** | `21,061` | **~5,265 tokens** | All 20 search, auth, watchlist, and guarded bidding tools |
| `search_listings_basic` (`limit: 10`) | `5,308` | **~1,327 tokens** | ~133 tokens/listing compact summary |
| `search_listings` (`limit: 10`) | `9,988` | **~2,497 tokens** | ~250 tokens/listing with seller/location/promotion metadata |
| `search_listings` (`include_details: true`, `limit: 2`) | `5,880` | **~1,470 tokens** | Full descriptions, parameters, and delivery options (~735 tok/listing) |
| `discover_ending_auctions` (`gpus`, `limit: 5`) | `5,469` | **~1,367 tokens** | Active auctions sorted soonest-ending first |
| `get_bidding_status` (`anon` / `authed`) | `608` / `754` | **~152** / **~189 tokens** | Compact countdown, min bid & winning status |

---

## 🚀 Quick Start & Multi-Platform Composition

### Official MCP Registry / IDE Store (Recommended)

No cloning or local build required — search for **`io.github.Eithoo/allegro-lokalnie-mcp`** (or **`Allegro Lokalnie MCP`**) in any client backed by the [Official MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Eithoo/allegro-lokalnie-mcp) / GitHub MCP Registry (VS Code, GitHub Copilot, and compatible MCP stores) for one-click install over `npm` or Docker (`ghcr.io`).

<details>
<summary>Install via <code>npx</code> (Antigravity, Cursor, Windsurf, VS Code, Claude Desktop, Claude Code)</summary>

1. **Antigravity:** Open **Additional Options (`...`) → MCP Servers** (or edit `~/.gemini/config/mcp_config.json`) and add the server entry below.
2. **Cursor / Windsurf / VS Code / Claude Desktop:** Add the same entry to your client's `mcp.json` / `claude_desktop_config.json`.

```json
{
  "mcpServers": {
    "allegro-lokalnie": {
      "command": "npx",
      "args": ["-y", "allegro-lokalnie-mcp"]
    }
  }
}
```

- **Minimal zero-auth monitor (`4` tools, ~1,520 tokens):** append `"--tool-mode", "basic"` to `args`.
- **CLI quick-add (Claude Code):** `claude mcp add allegro-lokalnie -- npx -y allegro-lokalnie-mcp`
- **Verify standalone:** `npx -y allegro-lokalnie-mcp --check-health --probe-network`

</details>

<details>
<summary>Pre-built Docker image (<code>ghcr.io</code>)</summary>

```bash
docker run -i --rm ghcr.io/eithoo/allegro-lokalnie-mcp:latest
```

</details>

<details>
<summary>Programmatic Multi-MCP Composition (<code>npm</code> library)</summary>

```bash
npm install allegro-lokalnie-mcp
```

```typescript
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createLokalnieMcpServer } from 'allegro-lokalnie-mcp';

const host = new McpServer({ name: 'marketplace-aggregator', version: '1.0.0' });
const lokalnie = createLokalnieMcpServer({
  server: host,
  toolPrefix: 'al_',
  toolMode: 'full',
});
```

</details>

---

## 💻 CLI Flags & Environment Variables

- **Flags:** `--help` (`-h`), `--version` (`-v`), `--check-health`, `--probe-network`, `--tool-mode <full|basic>`, `--domain <domain>`, `--debug`
- **Env Vars (Core):** `LOKALNIE_TOOL_MODE`, `LOKALNIE_SESSION_COOKIE`, `LOKALNIE_AUTH_PATH`, `LOKALNIE_PROXY_URL`, `LOKALNIE_ALLOW_LIVE_BIDDING`, `LOKALNIE_MAX_BID_PLN`, `LOKALNIE_HTTP_TIMEOUT_MS`, `LOKALNIE_EXCHANGE_RATES_JSON`, `LOKALNIE_LOG_LEVEL`
- **Env Vars (Pacing & WAF Resilience):** `LOKALNIE_MIN_REQUEST_INTERVAL_MS`, `LOKALNIE_MAX_REQUESTS_PER_MINUTE`, `LOKALNIE_WAF_COOLDOWN_MS`
- **Env Vars (24/7 Session Resilience):** `LOKALNIE_AUTH_REFRESH_CMD`, `LOKALNIE_AUTH_REFRESH_TIMEOUT_MS`, `LOKALNIE_AUTH_REFRESH_COOLDOWN_MS`, `LOKALNIE_ALERT_WEBHOOK_URL`, `LOKALNIE_EXPIRY_ALERT_HOURS`, `LOKALNIE_KEEPALIVE_INTERVAL_MS`

See [docs/installation.md](docs/installation.md) for defaults, webhook/refresh semantics, and non-secret `autoRefresh` telemetry exposed by `get_auth_status` and `check_health`.

---

## 🤝 Documentation & Ecosystem

- **Installation, Docker & Daemon Config:** [docs/installation.md](docs/installation.md)
- **Security Policy & Bidding Guardrails:** [docs/SECURITY.md](docs/SECURITY.md)
- **Test Infrastructure (`15` suites / `144` tests):** [docs/test-infrastructure.md](docs/test-infrastructure.md)
- **Contributing Guidelines:** [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)
- **Companion OLX Marketplace MCP:** [`olx-mcp-light`](https://github.com/Eithoo/olx-mcp-light)

---

## 📄 License

GNU General Public License v3.0 (GPL-3.0) — see [LICENSE](LICENSE) for details.

---

<sub>⚡ Vibe coded with Antigravity • Supervised by a technical human.</sub>

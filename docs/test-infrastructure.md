# Test Infrastructure & Verification Tiers

`allegro-lokalnie-mcp` uses **Vitest** (`vitest.config.ts`) across a 4-tier offline-safe verification architecture backed by `18` PII-sanitized real HTML & JSON fixtures in `tests/fixtures/`.

## Test Suites (`15` Suites / `219` Tests)

### Tier 1 — Unit & Fixture Contract Tests
- `tests/unit/m1-foundation.test.ts`: Domain config, 2-segment category resolution, currency conversions, word-boundary keyword folding, Polish price/bidder/grosze/auction timing math.
- `tests/unit/parsers.test.ts`: `node-html-parser` extraction against all real sanitized `/oferty`, `/uzytkownik`, and `/oferta` HTML fixtures (including 60-card pagination, anonymous SSR auction fallback, 0-bid vs multi-bid, promoted slots, and malformed/empty edge cases).
- `tests/unit/http-client.test.ts`: CookieJar persistence, `Set-Cookie` filtering before WAF trips, connection pooling, per-host pacing & rolling 60s RPM governor, inside-queue WAF fast-fail, unified adaptive WAF cooldown (`30s -> 120s -> 300s`) & `Retry-After` precedence/floor handling, env overrides (`LOKALNIE_MIN_REQUEST_INTERVAL_MS`, `LOKALNIE_MAX_REQUESTS_PER_MINUTE`, `LOKALNIE_WAF_COOLDOWN_MS`), retries (`GET` only), redirect hops, and SSRF validation.
- `tests/unit/auth.test.ts`: Cookie/cURL/callback import, anonymous `_ui_key` rejection, `LOKALNIE_SESSION_COOKIE` precedence, `SessionRefreshProvider` seam, and 4 auth MCP tools.
- `tests/unit/search-adapter-and-tools.test.ts`: URL construction, 60-card multi-page slicing, EUR/PLN exact post-conversion filtering, accurate filtered `totalCount` / `upstreamTotalCount` / `totalCountScope`, round-robin multi-query batching & `per_query_limit` fairness, `queryBreakdown`, partial batch/pagination/detail-enrichment WAF preservation, `include_images` WAF guard, `LokalnieAuthError` propagation, UUID->slug resolution, `Client%3A...` single-encoding, `similar_offers`, `/mobile_api`, and `5 MiB`/`20`-image caps.
- `tests/unit/auctions.test.ts`: Multi-page ending-soon sweeps (including partial results on mid-sweep WAF), dual-path `get_bidding_status`, 6-layer `place_bid` guardrails, and `/konto/oferty/{licytuje,kupione}` bid lists.
- `tests/unit/favorites.test.ts`: `/konto/oferty/obserwowane`, `/konto/wyszukiwania/obserwowane`, GraphQL `setFollowing` + REST fallback, `unfollowSearch`, and server-redirect auth checks.
- `tests/unit/cli-and-health.test.ts`: Strict CLI validation, `--domain` alias resolution (`PL`, `Poland`, `lokalnie`, `www.allegrolokalnie.pl`) and empty/invalid domain rejection, pacing/cooldown env docs, `performHealthCheck` proxy redaction, enriched `wafStatus` + per-host `rateLimit` + probe timeout guard, and `4` (`basic`) / `20` (`full`) tool counts.

### Tier 2 — Concurrency, Idempotency & Hardening Gates
- `tests/unit/concurrency-idempotency.test.ts`: Real local HTTP server socket cap check (`peakConnections <= 2`), non-GET zero-retry proof, concurrent in-flight `placeBid` deduplication (`1 PUT`), and concurrent `AuthStorage` writes.
- `tests/unit/session-resilience.test.ts`: Passive `Set-Cookie` (`_ui_key`, `_cmuid`, `wdctx`) persistence, `auth.json` `mtime` hot-reload, single-flight `withAuthRetry` recovery & cooldown gating, `ExecFileSessionRefreshProvider` (`shell: false`), `SessionAlertNotifier` SSRF/rate-limiting, pure-HTTP keep-alive clamping (`>= 900000` ms), and non-secret `autoRefresh` telemetry.
- `tests/unit/security-hardening.test.ts`: SSRF/DNS IPv4/IPv6 private IP blocking, regex secret redaction across logs/errors, file permissions, and bidding ceiling policies.
- `tests/unit/code-quality.test.ts`: TypeScript AST zero-`var` enforcement across `src/**/*.ts` and `dist/index.js`, `modernizeBundledEsmOutput` AST restoration (`class`, `let`/`const`, duplicate top-level `var` lowering/removal/rejection, template/string/comment/shebang preservation), acyclic leaf dependency checks, and cross-file engine/version parity.
- `tests/unit/release-manifest.test.ts`: Official MCP Registry `server.json` schema (`2025-12-11`), description length, `package.json` `mcpName`/version/`bin` parity, `package.json` `files` (`dist/index.js` and `dist/index.d.ts` without `"dist"` or sourcemaps), `Dockerfile` OCI labels and `HEALTHCHECK` omission, and workflow SHA-pinning (`@[0-9a-f]{40}`) + `publish-docker` QEMU/multi-arch parity.

### Tier 3 — Library & Multi-MCP Composability
- `tests/unit/composability.test.ts`: Multi-platform `McpServer` hosting with `toolPrefix`, Proxy atomic rollback on collision, and `isConnected()` guards.

### Tier 4 — End-to-End Protocol Integration
- `tests/integration/mcp-server.test.ts`: `InMemoryTransport` verification of all `4` `basic` zero-auth tools and all `20` `full` tools including exact MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), auth gating, concurrent batched `search_listings` WAF incident replay (partial preservation + inside-queue circuit-breaker fast-fail), and `check_health` degradation & `probe_network` recovery.

## Running Commands

```bash
npm run typecheck
npm run build
npm test
npm pack --dry-run
```

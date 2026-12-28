# Security & Safety Model

## Credential Storage & Session Hygiene

- **No Anonymous Escalation:** `_ui_key` cookies issued on public `/oferty/...` pages are anonymous. Authentication is verified strictly against non-empty `current_user.id` in `<html data-config>` and `/konto/*` responses.
- **Restrictive Permissions:** Local sessions in `auth.json` (`0o600` file, `0o700` parent directory) are updated atomically with FIFO async serialization locks.
- **Unified Leaf Redaction & Log Sanitization:** `src/utils/redact.ts` provides zero-internal-import `maskProxyUrl`, `redactSensitiveText`, and `sanitizeLogText` helpers used uniformly across `logger` (`stderr`), `LokalnieError`/`LokalnieApiError`, `toToolError()` MCP responses, `auth/alerts.ts`, `auth/manager.ts`, `auth/refresh-providers.ts`, `http/client.ts`, and `check_health`:
  - Redacts proxy passwords and username-only proxy tokens (including percent-encoded values), embedded URL userinfo (`user:pass@`, `:pass@`, `token@`), raw and JSON-quoted `Cookie` / `Set-Cookie` / `Authorization` / `Proxy-Authorization` headers, `Bearer`/`Basic` tokens, OAuth `?code=` query params, JWTs (`eyJ...`), `_ui_key`, `wdctx`, `_cmuid`, `SFMyNTY.*` session tokens, and `X-CSRF-Token` values.
  - Strips ANSI CSI/OSC/2-byte escape sequences and replaces C0/DEL control characters (`\r`, `\n`, `\t`, etc.) with spaces after secret redaction so `stderr` logs remain immune to single-line log injection and terminal escape injection.
- **Stdio Transport Hygiene:** `stdout` is strictly reserved for MCP JSON-RPC frames; all diagnostic logging writes to `stderr`.

## Transport, TLS, Redirects & Pacing Controls

- **Strict TLS Certificate Verification:** `LokalnieHttpClient` enforces `https: { rejectUnauthorized: true }` by default (explicitly overriding `got-scraping`'s default) while preserving Chrome TLS fingerprint impersonation.
- **Redirect & Cross-Origin Credential Hardening:**
  - `followRedirect: false` is decoupled from `manualRedirects` so disabling redirects does not enter manual hop-following unless `manualRedirects` or `validateRedirectUrl` is enabled.
  - Cross-origin manual redirects strip `Cookie`, `X-CSRF-Token`, `Authorization`, `Proxy-Authorization`, `Origin`, and `Referer` headers before following the next hop and never ingest `Set-Cookie` headers from off-domain hosts into the marketplace `CookieJar`.
  - Authenticated JSON endpoints (`GET /api/offers/biddings/{id}`, `POST /mobile_api`, `PUT /api/offers/{id}/follow`) and `place_bid` (`PUT /api/offers/biddings/{id}`) set `followRedirect: false, manualRedirects: false`, rejecting `3xx` redirects as `LokalnieAuthError` (without replaying `PUT`/`POST` mutations or falling back on `/mobile_api` `3xx`).
- **Cancellable Requests & Bounded Pacing:**
  - `AbortSignal` propagates through `runWithPacing`, `sleep` timers, `executeTextRequest` retries, and `defaultGotScrapingRequester`; `check_health({ probe_network: true })` aborts its `AbortController` on timeout (`3_000ms`) so queued probes are cancelled cleanly.
  - Upstream `429` `Retry-After` waits exceeding `min(timeoutMs, 30_000)` fast-fail immediately with `LokalnieApiError(429)` (bypassed only by explicit `bypassWafCheck` probes).
  - `LOKALNIE_HTTP_TIMEOUT_MS` is bounded to `[1_000, 120_000]` ms, `destroy()` cancels active sleep timers with `LOKALNIE_HTTP_DESTROYED`, and the per-host pacing map is bounded (`256` entries with `5m` idle eviction).

## SSRF, DNS Rebinding & Payload Caps

- Offer and seller URLs are validated strictly to HTTPS `allegrolokalnie.pl` without embedded credentials or custom ports.
- Image downloads (`a.allegroimg.com`, `allegroimg.com`, `assets.allegrostatic.com`) enforce HTTPS-only URLs, DNS IPv4/IPv6 private/loopback/link-local validation (`createSafeDnsLookup`, `validateResolvedHostIps`), manual redirect checking (`<= 3` hops), `5 MiB` decoded image budget, and hard `<= 20` attached images.
- **Session Alert Webhooks (`SessionAlertNotifier`):**
  - Webhook URLs enforce HTTPS (or HTTP strictly on loopback `localhost` / `127.0.0.1` / `::1`) without embedded credentials, blocking cloud metadata hosts and disallowed IPv4/IPv6 ranges including `::`, `fe80::/10`, `fd00:ec2::254`, `::ffff:0:0/96`, IPv4-compatible `::/96` (except `::1`), and NAT64 `64:ff9b::/96`.
  - Non-custom transports pin socket-level DNS resolution via `createAlertSafeDnsLookup` (re-validating all resolved IPs at TCP connect time to mitigate DNS rebinding / TOCTOU) and clamp timeouts to `MAX_ALERT_TIMEOUT_MS`.
  - `getMaskedWebhookUrl()` and error sanitizers mask non-root webhook paths as `${origin}/***` (stripping path secrets, query strings, and fragments).
- Upstream non-image responses are bounded to `10 MiB`.

## 6-Layer `place_bid` Defense-in-Depth

1. **Exact Integer Grosze Math:** `max_price_limit_pln`, `bid_amount_pln`, and `LOKALNIE_MAX_BID_PLN` reject non-finite/non-positive numbers and `> 2` decimal places (`plnToGrosze`).
2. **Verified Live Auth + CSRF:** Requires authenticated session and `X-CSRF-Token` before bidding.
3. **Live Offer Checks:** Refetches live bidding state and rejects non-bidding offers, seller's own auctions, ended auctions (`(endMs - nowMs) <= 0`), and unavailable offers.
4. **No Self-Outbidding:** `skip_if_winning` defaults to `true`.
5. **Hard Budget Ceilings:** Enforces minimum `+1.00 PLN` (`100` grosze) increment rule, caller `max_price_limit_pln`, and non-overridable `LOKALNIE_MAX_BID_PLN`.
6. **Dual Live-Execution Opt-In + Idempotency:** `dry_run` defaults to `true`, AND live `PUT` calls require `LOKALNIE_ALLOW_LIVE_BIDDING=true` plus 0 retries on non-GET mutations, `followRedirect: false` / `manualRedirects: false`, and concurrent/cached `idempotency_key` deduplication.

## WAF Circuit Breaker

- Challenge detection (`HTTP 429`/`403` or `allegrocaptcha` / DataDome interstitials) runs **before** ingesting `Set-Cookie` headers and trips a per-domain cooldown (`DEFAULT_WAF_COOLDOWN_MS`), except for external CDN image fetches (`skipWafBreakerTrip: true`), which isolate CDN `403` challenges from the marketplace breaker.
- Only `2xx` responses from the target domain clear WAF cooldown/strike state (`3xx` redirects never clear WAF state).
- `LokalnieWafError` and `LokalnieAuthError` always propagate directly and are never swallowed into fallback branches.

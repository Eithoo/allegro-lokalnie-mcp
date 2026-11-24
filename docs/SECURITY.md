# Security & Safety Model

## Credential Storage & Session Hygiene

- **No Anonymous Escalation:** `_ui_key` cookies issued on public `/oferty/...` pages are anonymous. Authentication is verified strictly against non-empty `current_user.id` in `<html data-config>` and `/konto/*` responses.
- **Restrictive Permissions:** Local sessions in `auth.json` (`0o600` file, `0o700` parent directory) are updated atomically with FIFO async serialization locks.
- **Strict Redaction:** Proxy passwords (including percent-encoded values), `_ui_key`, `SFMyNTY.*` tokens, and `X-CSRF-Token` values are redacted across `stderr` logs, `LokalnieError`/`LokalnieApiError` fields, and `check_health` reports.
- **Stdio Transport Hygiene:** `stdout` is strictly reserved for MCP JSON-RPC frames; all diagnostic logging writes to `stderr`.

## SSRF, DNS Rebinding & Payload Caps

- Offer and seller URLs are validated strictly to HTTPS `allegrolokalnie.pl` without embedded credentials or custom ports.
- Image downloads (`a.allegroimg.com`, `allegroimg.com`, `assets.allegrostatic.com`) enforce HTTPS-only URLs, DNS IPv4/IPv6 private/loopback/link-local validation (`createSafeDnsLookup`, `validateResolvedHostIps`), manual redirect checking (`<= 3` hops), `5 MiB` decoded image budget, and hard `<= 20` attached images.
- Upstream non-image responses are bounded to `10 MiB`.

## 6-Layer `place_bid` Defense-in-Depth

1. **Exact Integer Grosze Math:** `max_price_limit_pln`, `bid_amount_pln`, and `LOKALNIE_MAX_BID_PLN` reject non-finite/non-positive numbers and `> 2` decimal places (`plnToGrosze`).
2. **Verified Live Auth + CSRF:** Requires authenticated session and `X-CSRF-Token` before bidding.
3. **Live Offer Checks:** Refetches live bidding state and rejects non-bidding offers, seller's own auctions, ended auctions (`(endMs - nowMs) <= 0`), and unavailable offers.
4. **No Self-Outbidding:** `skip_if_winning` defaults to `true`.
5. **Hard Budget Ceilings:** Enforces minimum `+1.00 PLN` (`100` grosze) increment rule, caller `max_price_limit_pln`, and non-overridable `LOKALNIE_MAX_BID_PLN`.
6. **Dual Live-Execution Opt-In + Idempotency:** `dry_run` defaults to `true`, AND live `PUT` calls require `LOKALNIE_ALLOW_LIVE_BIDDING=true` plus 0 retries on non-GET mutations and concurrent/cached `idempotency_key` deduplication.

## WAF Circuit Breaker

- Challenge detection (`HTTP 429`/`403` or `allegrocaptcha` / DataDome interstitials) runs **before** ingesting `Set-Cookie` headers and trips a per-domain cooldown (`DEFAULT_WAF_COOLDOWN_MS`).
- `LokalnieWafError` and `LokalnieAuthError` always propagate directly and are never swallowed into fallback branches.

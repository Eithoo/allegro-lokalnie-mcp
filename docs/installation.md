# Installation & Deployment Guide

## Requirements

- **Node.js `>= 24.0.0`** (uses native ESM and modern TypeScript build output).
- Zero browser runtime required (`got-scraping` + `node-html-parser`).

## Official MCP Registry (One-Click Install)

`allegro-lokalnie-mcp` is published in the Official MCP Registry as **`io.github.Eithoo/allegro-lokalnie-mcp`** (with both `npm` and `oci` / GHCR packages). In VS Code, GitHub Copilot, or any MCP Registry-enabled client, search for **`Allegro Lokalnie MCP`** and install directly.

## Quick Start via `npx`

Verify the CLI without cloning the repository:

```bash
npx -y allegro-lokalnie-mcp --check-health --probe-network
```

## MCP Client Configuration (`Antigravity`, `Cursor`, `Windsurf`, `VS Code`, `Claude Desktop`, `Claude Code`)

- **Antigravity:** Open **Additional Options (`...`) → MCP Servers** or edit `~/.gemini/config/mcp_config.json`.
- **Cursor / Windsurf / VS Code / Claude Desktop:** Edit `mcp.json` or `claude_desktop_config.json`.
- **Claude Code CLI:** `claude mcp add allegro-lokalnie -- npx -y allegro-lokalnie-mcp` (append `--tool-mode basic` for `basic` mode).

### Full Mode (`20` Tools — Default)

All `10` public tools work with zero configuration; add `LOKALNIE_SESSION_COOKIE` (or call `login_complete` interactively) only if you want account tools (`list_favorites`, `place_bid`, etc.):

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

With optional headless session cookie and explicit live-bidding lock:

```json
{
  "mcpServers": {
    "allegro-lokalnie": {
      "command": "npx",
      "args": ["-y", "allegro-lokalnie-mcp", "--tool-mode", "full"],
      "env": {
        "LOKALNIE_SESSION_COOKIE": "_ui_key=SFMyNTY...",
        "LOKALNIE_ALLOW_LIVE_BIDDING": "false"
      }
    }
  }
}
```

### Zero-Auth Monitor (`basic` Mode — `4` Tools)

```json
{
  "mcpServers": {
    "allegro-lokalnie-monitor": {
      "command": "npx",
      "args": ["-y", "allegro-lokalnie-mcp", "--tool-mode", "basic"]
    }
  }
}
```

## Headless Linux & Docker Deployment (`ghcr.io`)

Pull the pre-built Alpine image directly from GitHub Container Registry (no local build required):

```bash
docker run -i --rm \
  -e LOKALNIE_TOOL_MODE=full \
  -e LOKALNIE_SESSION_COOKIE="_ui_key=SFMyNTY..." \
  -v allegro_lokalnie_auth:/home/node/.allegro-lokalnie \
  ghcr.io/eithoo/allegro-lokalnie-mcp:latest
```

## Build from Source (Contributors)

```bash
git clone https://github.com/Eithoo/allegro-lokalnie-mcp.git
cd allegro-lokalnie-mcp
npm install
npm run typecheck
npm run build
node dist/index.js --check-health
```

## Programmatic ES Module Composition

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

## 24/7 Linux Homelab Session Resilience

- **Zero-auth indefinite operation:** All `4` `basic` tools and `10` read-only tools work with zero login and never expire.
- **Passive `Set-Cookie` rotation & live `auth.json` reload:** When authenticated via `auth.json` (not `LOKALNIE_SESSION_COOKIE`), rotated `_ui_key`, `_cmuid`, and `wdctx` cookies from upstream responses are atomically persisted (`0o600`), extending `expiresAt` by 30 days on `_ui_key` rotation. External updates to `auth.json` are detected via file `mtime` and hot-reloaded into memory without restarting the MCP server.
- **Optional pure-HTTP keep-alive (`LOKALNIE_KEEPALIVE_INTERVAL_MS`):** Setting a positive interval (clamped to a minimum of `900000` ms / `15m`) enables a periodic pure-HTTP `GET /konto/oferty/obserwowane` heartbeat while authenticated and not WAF-blocked.
- **Expiry & revocation webhook alerts (`LOKALNIE_ALERT_WEBHOOK_URL`):** Sends rate-limited (`6h` min interval per event) non-secret JSON `POST` alerts (`expiry_warning` when `<48h` remain by default, `session_revoked`, `refresh_failed`, `refresh_recovered`) to Telegram, `ntfy`, or Home Assistant webhooks. Only `https://` URLs or loopback `http://` (`localhost`, `127.0.0.1`, `::1`) are allowed; embedded credentials, link-local IPs, and cloud metadata hosts are rejected.
- **Unattended refresh hook (`LOKALNIE_AUTH_REFRESH_CMD`):** Runs a local executable path or JSON argv array via `execFile` (`shell: false`, no shell metacharacters) with `--platform=allegro_lokalnie`, `--domain=<domain>`, and `--reason=<reason>` on single-flight recovery. Outputs either fresh credentials on stdout or updates `auth.json` directly (empty stdout on exit `0`). Designed for local cookie-export helpers or token brokers — never store raw Allegro passwords or implement CAPTCHA bypasses. Non-secret `autoRefresh` status is surfaced by `get_auth_status` and `check_health`.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `LOKALNIE_TOOL_MODE` | `full` | Tool profile (`full` = 20 tools, `basic` = 4 zero-auth tools) |
| `LOKALNIE_SESSION_COOKIE` | — | Pre-authenticated `_ui_key` / Cookie / cURL for headless daemons (overrides `auth.json`) |
| `LOKALNIE_AUTH_PATH` | `~/.allegro-lokalnie/auth.json` | Persistent session JSON storage path (`0o600`) |
| `LOKALNIE_AUTH_REFRESH_CMD` | — | Local executable path or JSON argv array run via `execFile` (`shell: false`) for unattended refresh |
| `LOKALNIE_AUTH_REFRESH_TIMEOUT_MS` | `30000` | Timeout in ms for `LOKALNIE_AUTH_REFRESH_CMD` |
| `LOKALNIE_AUTH_REFRESH_COOLDOWN_MS` | `1800000` | Cooldown in ms after a failed refresh attempt (`0` disables, positive clamped `>= 1000`) |
| `LOKALNIE_ALERT_WEBHOOK_URL` | — | `https://` or loopback `http://` webhook URL for `expiry_warning` / revocation / recovery alerts |
| `LOKALNIE_EXPIRY_ALERT_HOURS` | `48` | Hours before `expiresAt` to emit an `expiry_warning` alert (minimum `1`) |
| `LOKALNIE_KEEPALIVE_INTERVAL_MS` | — | Pure-HTTP keep-alive heartbeat interval in ms (disabled when unset; min `900000` / `15m`) |
| `LOKALNIE_PROXY_URL` | — | Optional HTTP(S) proxy URL (credentials redacted from logs/diagnostics) |
| `LOKALNIE_ALLOW_LIVE_BIDDING` | `false` | Must equal `true` to allow live `PUT /api/offers/biddings/{id}` bids |
| `LOKALNIE_MAX_BID_PLN` | — | Optional non-overridable global bid cap in PLN |
| `LOKALNIE_HTTP_TIMEOUT_MS` | `15000` | Upstream HTTP request timeout in milliseconds |
| `LOKALNIE_MIN_REQUEST_INTERVAL_MS` | `900` | Minimum per-host pacing delay between requests in ms (+ `0`–`300` ms jitter; `0` disables pacing and auto-disables default RPM unless explicitly set) |
| `LOKALNIE_MAX_REQUESTS_PER_MINUTE` | `20` | Rolling 60s per-host request cap (`0` disables; auto-disabled when `LOKALNIE_MIN_REQUEST_INTERVAL_MS=0` unless explicitly set) |
| `LOKALNIE_WAF_COOLDOWN_MS` | `300000` | Maximum fallback WAF circuit-breaker cooldown cap in ms (adaptive ladder `30s -> 120s -> 300s`; upstream `Retry-After` clamped `5s`–`600s`) |
| `LOKALNIE_EXCHANGE_RATES_JSON` | — | Optional JSON overrides for currency conversion rates per `1 PLN` |
| `LOKALNIE_LOG_LEVEL` | `info` | `stderr`-only log verbosity (`debug`, `info`, `warn`, `error`) |

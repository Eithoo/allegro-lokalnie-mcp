# Installation & Deployment Guide

## Requirements

- **Node.js `>= 24.0.0`** (uses native ESM and modern TypeScript build output).
- Zero browser runtime required (`got-scraping` + `cheerio`).

## Build from Source

```bash
npm install
npm run typecheck
npm run build
node dist/index.js --check-health
```

## MCP Client Configuration (`Claude Desktop`, `Cursor`, etc.)

### Full Mode (`20` Tools)

```json
{
  "mcpServers": {
    "allegro-lokalnie": {
      "command": "node",
      "args": ["/path/to/allegro-lokalnie-mcp/dist/index.js", "--tool-mode", "full"],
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
      "command": "node",
      "args": ["/path/to/allegro-lokalnie-mcp/dist/index.js", "--tool-mode", "basic"]
    }
  }
}
```

## Headless Linux & Docker Deployment

```bash
docker build -t allegro-lokalnie-mcp .
docker run -i --rm \
  -e LOKALNIE_TOOL_MODE=full \
  -e LOKALNIE_SESSION_COOKIE="_ui_key=SFMyNTY..." \
  -v allegro_lokalnie_auth:/home/node/.allegro-lokalnie \
  allegro-lokalnie-mcp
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

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `LOKALNIE_TOOL_MODE` | `full` | Tool profile (`full` = 20 tools, `basic` = 4 zero-auth tools) |
| `LOKALNIE_SESSION_COOKIE` | — | Pre-authenticated `_ui_key` / Cookie / cURL for headless daemons |
| `LOKALNIE_AUTH_PATH` | `~/.allegro-lokalnie/auth.json` | Persistent session JSON storage path (`0o600`) |
| `LOKALNIE_PROXY_URL` | — | Optional HTTP(S) proxy URL (credentials redacted from logs/diagnostics) |
| `LOKALNIE_ALLOW_LIVE_BIDDING` | `false` | Must equal `true` to allow live `PUT /api/offers/biddings/{id}` bids |
| `LOKALNIE_MAX_BID_PLN` | — | Optional non-overridable global bid cap in PLN |
| `LOKALNIE_HTTP_TIMEOUT_MS` | `20000` | Upstream HTTP request timeout in milliseconds (`1000`–`120000`) |
| `LOKALNIE_EXCHANGE_RATES_JSON` | — | Optional JSON overrides for currency conversion rates per `1 PLN` |
| `LOKALNIE_LOG_LEVEL` | `info` | `stderr`-only log verbosity (`debug`, `info`, `warn`, `error`) |

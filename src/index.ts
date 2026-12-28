/**
 * @fileoverview Public library barrel export and stdio CLI entrypoint for `allegro-lokalnie-mcp`.
 *
 * When executed directly (`node dist/index.js` or `npx allegro-lokalnie-mcp`),
 * handles CLI flags (`--help`, `--version`, `--check-health`, `--probe-network`,
 * `--tool-mode`, `--domain`, `--debug`) or starts the MCP server on stdio.
 * When imported as an ES module, exports the composable factory, adapter, services,
 * parsers, HTTP client, errors, and domain types cleanly.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  DEFAULT_DOMAIN,
  resolveSingleDomain,
  SUPPORTED_DOMAINS,
  type LokalnieDomain,
} from './config/domains.js';
import type { LokalnieToolMode } from './config/tool-mode.js';
import { createLokalnieMcpServer } from './server.js';
import { performHealthCheck } from './tools/health.tools.js';
import { logger } from './utils/logger.js';
import { SERVER_VERSION } from './version.js';

export * from './config/categories.js';
export * from './config/domains.js';
export * from './config/tool-mode.js';
export * from './version.js';
export * from './types/domain.js';
export * from './types/api.js';
export * from './http/cookie-jar.js';
export * from './http/errors.js';
export * from './http/client.js';
export * from './auth/storage.js';
export * from './auth/alerts.js';
export * from './auth/refresh-providers.js';
export * from './auth/manager.js';
export * from './parsers/listing.parser.js';
export * from './parsers/offer.parser.js';
export * from './parsers/account.parser.js';
export * from './adapters/lokalnie.js';
export * from './features/auctions.js';
export * from './features/favorites.js';
export * from './tools/response.js';
export * from './tools/auth.tools.js';
export * from './tools/search.tools.js';
export * from './tools/favorites.tools.js';
export * from './tools/auctions.tools.js';
export * from './tools/health.tools.js';
export * from './utils/currency.js';
export * from './utils/formatters.js';
export * from './utils/lru-cache.js';
export * from './utils/logger.js';
export * from './server.js';

export interface CliArgs {
  help: boolean;
  version: boolean;
  checkHealth: boolean;
  toolMode?: LokalnieToolMode;
  debug: boolean;
  domain?: string;
  probeNetwork?: boolean;
  unknownOptions?: string[];
  validationErrors?: string[];
}

function addValidationError(args: CliArgs, message: string): void {
  if (!args.validationErrors) {
    args.validationErrors = [];
  }
  args.validationErrors.push(message);
}

function parseStrictToolMode(rawValue: string): LokalnieToolMode | null {
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === 'full') {
    return 'full';
  }
  if (normalized === 'basic' || normalized === 'lite') {
    return 'basic';
  }
  return null;
}

function parseStrictDomain(rawValue: string): LokalnieDomain | null {
  if (rawValue.trim() === '') {
    return null;
  }
  try {
    return resolveSingleDomain(rawValue);
  } catch {
    return null;
  }
}

/**
 * Parses CLI flags into a structured {@link CliArgs} object.
 */
export function parseCliArgs(argv: string[] = process.argv.slice(2)): CliArgs {
  const result: CliArgs = {
    help: false,
    version: false,
    checkHealth: false,
    debug: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--version' || arg === '-v') {
      result.version = true;
    } else if (arg === '--check-health' || arg === '--health') {
      result.checkHealth = true;
    } else if (arg === '--probe-network') {
      result.probeNetwork = true;
    } else if (arg === '--debug') {
      result.debug = true;
    } else if (arg === '--tool-mode') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        addValidationError(result, 'Option --tool-mode requires a value (full or basic).');
      } else {
        i += 1;
        const mode = parseStrictToolMode(next);
        if (!mode) {
          addValidationError(
            result,
            `Invalid --tool-mode '${next}'. Expected 'full' or 'basic'.`
          );
        } else {
          result.toolMode = mode;
        }
      }
    } else if (arg.startsWith('--tool-mode=')) {
      const raw = arg.slice('--tool-mode='.length);
      const mode = parseStrictToolMode(raw);
      if (!mode) {
        addValidationError(
          result,
          `Invalid --tool-mode '${raw}'. Expected 'full' or 'basic'.`
        );
      } else {
        result.toolMode = mode;
      }
    } else if (arg === '--domain') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        addValidationError(
          result,
          `Option --domain requires a value (${SUPPORTED_DOMAINS.join(', ')}).`
        );
      } else {
        i += 1;
        const domain = parseStrictDomain(next);
        if (!domain) {
          addValidationError(
            result,
            `Invalid --domain '${next}'. Supported domains: ${SUPPORTED_DOMAINS.join(', ')}.`
          );
        } else {
          result.domain = domain;
        }
      }
    } else if (arg.startsWith('--domain=')) {
      const raw = arg.slice('--domain='.length);
      const domain = parseStrictDomain(raw);
      if (!domain) {
        addValidationError(
          result,
          `Invalid --domain '${raw}'. Supported domains: ${SUPPORTED_DOMAINS.join(', ')}.`
        );
      } else {
        result.domain = domain;
      }
    } else if (arg.startsWith('-')) {
      if (!result.unknownOptions) {
        result.unknownOptions = [];
      }
      result.unknownOptions.push(arg);
    } else {
      addValidationError(result, `Unexpected positional argument '${arg}'.`);
    }
  }

  return result;
}

/**
 * Formats CLI usage & options help text.
 */
export function formatHelpText(): string {
  return [
    `allegro-lokalnie-mcp v${SERVER_VERSION}`,
    '',
    'Zero-browser MCP server for Allegro Lokalnie (search, ending auctions, watchlists & guarded bidding).',
    '',
    'Usage:',
    '  allegro-lokalnie-mcp [options]',
    '',
    'Options:',
    '  -h, --help                 Show this help text and exit',
    '  -v, --version              Print version number and exit',
    '  --check-health             Run diagnostics check and print JSON report',
    '  --probe-network            Execute live 3s GET /oferty probe with --check-health',
    '  --tool-mode <full|basic>   Tool profile: full (20 tools, default) or basic (4 read-only)',
    `  --domain <domain>          Default domain (default: ${DEFAULT_DOMAIN})`,
    '  --debug                    Enable verbose debug logging to stderr',
    '',
    'Environment Variables:',
    '  LOKALNIE_TOOL_MODE                "full" (default) or "basic"',
    '  LOKALNIE_SESSION_COOKIE           Pre-authenticated _ui_key / Cookie / cURL for headless daemons',
    '  LOKALNIE_AUTH_PATH                Persistent session JSON path (default: ~/.allegro-lokalnie/auth.json)',
    '  LOKALNIE_AUTH_REFRESH_CMD         Optional local refresh command/JSON argv for unattended re-auth',
    '  LOKALNIE_AUTH_REFRESH_TIMEOUT_MS  Refresh command timeout in ms (default: 30000)',
    '  LOKALNIE_AUTH_REFRESH_COOLDOWN_MS Cooldown after failed refresh in ms (default: 1800000)',
    '  LOKALNIE_ALERT_WEBHOOK_URL        Optional HTTPS (or loopback HTTP) webhook URL for session alerts',
    '  LOKALNIE_EXPIRY_ALERT_HOURS       Hours before expiry to emit warning alert (default: 48)',
    '  LOKALNIE_KEEPALIVE_INTERVAL_MS    Optional pure-HTTP keep-alive interval in ms (min: 900000)',
    '  LOKALNIE_PROXY_URL                Optional HTTP(S) proxy URL (credentials auto-masked in logs)',
    '  LOKALNIE_ALLOW_LIVE_BIDDING       Set "true" to enable live PUT /api/offers/biddings/{id} calls',
    '  LOKALNIE_MAX_BID_PLN              Optional hard server-side maximum bid ceiling in PLN',
    '  LOKALNIE_HTTP_TIMEOUT_MS          Upstream HTTP request timeout in ms (1000-120000)',
    '  LOKALNIE_MIN_REQUEST_INTERVAL_MS  Min per-host delay between requests in ms (default: 900, 0 disables)',
    '  LOKALNIE_MAX_REQUESTS_PER_MINUTE  Max requests per host per rolling 60s window (default: 20, 0 disables)',
    '  LOKALNIE_WAF_COOLDOWN_MS          Max WAF circuit-breaker cooldown cap in ms (default: 300000)',
    '  LOKALNIE_EXCHANGE_RATES_JSON      Optional JSON map of currency rates per 1 PLN',
    '  LOKALNIE_LOG_LEVEL                Log level: debug, info, warn, error',
  ].join('\n');
}

/**
 * Dispatches standalone CLI commands (`--help`, `--version`, `--check-health`).
 */
export async function handleCliCommand(args: CliArgs): Promise<number | null> {
  if (args.unknownOptions && args.unknownOptions.length > 0) {
    process.stderr.write(
      `Error: Unknown option '${args.unknownOptions[0]!}'\nSee --help for available options.\n`
    );
    return 1;
  }

  if (args.validationErrors && args.validationErrors.length > 0) {
    process.stderr.write(
      `Error: ${args.validationErrors[0]!}\nSee --help for available options.\n`
    );
    return 1;
  }

  if (args.help) {
    console.log(formatHelpText());
    return 0;
  }

  if (args.version) {
    console.log(SERVER_VERSION);
    return 0;
  }

  if (args.checkHealth) {
    const report = await performHealthCheck({
      probeNetwork: args.probeNetwork,
      domain: args.domain,
      toolMode: args.toolMode,
    });
    console.log(JSON.stringify(report, null, 2));
    return report.status === 'ok' ? 0 : 1;
  }

  return null;
}

/**
 * Bootstraps the MCP server over `StdioServerTransport` with re-entrant graceful shutdown.
 */
export async function startServer(args: CliArgs = parseCliArgs([])): Promise<void> {
  if (args.debug) {
    process.env.LOKALNIE_LOG_LEVEL = 'debug';
  }
  if (args.toolMode) {
    process.env.LOKALNIE_TOOL_MODE = args.toolMode;
  }

  const { server, toolMode, authManager, destroy } = createLokalnieMcpServer({
    toolMode: args.toolMode,
    defaultDomain: args.domain ? resolveSingleDomain(args.domain) : DEFAULT_DOMAIN,
  });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const onSigint = (): void => {
    void shutdown('SIGINT', true);
  };
  const onSigterm = (): void => {
    void shutdown('SIGTERM', true);
  };

  const shutdown = async (reason: string, exitProcess: boolean): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);

    logger.info(`Shutting down allegro-lokalnie-mcp (${reason})`);
    authManager.stopKeepAlive();
    try {
      await server.close();
    } catch (error) {
      logger.warn('Error closing MCP server during shutdown', error);
    }
    destroy();

    if (exitProcess) {
      process.exit(0);
    }
  };

  server.server.onclose = () => {
    void shutdown('transport_close', false);
  };

  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    await server.connect(transport);
  } catch (error) {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    destroy();
    throw error;
  }

  logger.info(`allegro-lokalnie-mcp server started on stdio transport (mode: ${toolMode})`);
}

export const main = startServer;

/**
 * Main entrypoint executing CLI dispatch or starting the stdio MCP server.
 */
export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number | void> {
  const args = parseCliArgs(argv);

  if (
    (args.unknownOptions && args.unknownOptions.length > 0) ||
    (args.validationErrors && args.validationErrors.length > 0)
  ) {
    const exitCode = await handleCliCommand(args);
    return exitCode ?? 1;
  }

  if (args.debug) {
    process.env.LOKALNIE_LOG_LEVEL = 'debug';
  }
  if (args.toolMode) {
    process.env.LOKALNIE_TOOL_MODE = args.toolMode;
  }

  const exitCode = await handleCliCommand(args);
  if (exitCode !== null) {
    return exitCode;
  }

  await startServer(args);
}

function normalizeExecutionPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync(resolved);
  } catch {
    // Keep resolved path
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/**
 * Returns true when running directly as the CLI process rather than imported as an ES module.
 */
export function isDirectExecution(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    const currentFile = normalizeExecutionPath(fileURLToPath(import.meta.url));
    const entryFile = normalizeExecutionPath(entryArg);
    return currentFile === entryFile;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runCli()
    .then((exitCode) => {
      if (typeof exitCode === 'number') {
        process.exit(exitCode);
      }
    })
    .catch((error: unknown) => {
      logger.error('Fatal error starting allegro-lokalnie-mcp', error);
      process.exit(1);
    });
}

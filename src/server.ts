/**
 * @fileoverview Dependency injection container and composable MCP server factory
 * for `allegro-lokalnie-mcp`.
 *
 * Exposes `4` zero-auth tools in `basic` mode or all `20` v1 tools in `full` mode,
 * supporting `{ server?, toolPrefix?, toolMode?, ... }` multi-MCP composition with
 * atomic Proxy rollback on registration collision.
 */

import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { LokalnieAdapter } from './adapters/lokalnie.js';
import { SessionAlertNotifier } from './auth/alerts.js';
import { AuthManager } from './auth/manager.js';
import { createDefaultRefreshProviderFromEnv } from './auth/refresh-providers.js';
import { AuthStorage } from './auth/storage.js';
import { DEFAULT_DOMAIN, type LokalnieDomain } from './config/domains.js';
import { resolveToolMode, type LokalnieToolMode } from './config/tool-mode.js';
import { AuctionsService } from './features/auctions.js';
import { FavoritesService } from './features/favorites.js';
import {
  LokalnieHttpClient,
  type LokalnieHttpClientConfig,
  type ProxyResolver,
  type SessionRefreshProvider,
} from './http/client.js';
import { LokalnieError } from './http/errors.js';
import { registerAuctionTools } from './tools/auctions.tools.js';
import { registerAuthTools } from './tools/auth.tools.js';
import { registerFavoritesTools } from './tools/favorites.tools.js';
import { registerHealthTools } from './tools/health.tools.js';
import { normalizeToolPrefix } from './tools/response.js';
import { registerSearchTools } from './tools/search.tools.js';
import { SERVER_VERSION } from './version.js';

export { resolveToolMode, type LokalnieToolMode } from './config/tool-mode.js';

export interface LokalnieMcpServerOptions {
  httpClientConfig?: LokalnieHttpClientConfig;
  httpClient?: LokalnieHttpClient;
  authFilePath?: string;
  authStorage?: AuthStorage;
  authManager?: AuthManager;
  adapter?: LokalnieAdapter;
  auctionsService?: AuctionsService;
  favoritesService?: FavoritesService;
  defaultDomain?: LokalnieDomain;
  toolMode?: LokalnieToolMode;
  server?: McpServer;
  toolPrefix?: string;
  proxyUrl?: string;
  proxyResolver?: ProxyResolver;
  sessionRefreshProvider?: SessionRefreshProvider;
  alertNotifier?: SessionAlertNotifier;
  enableKeepAlive?: boolean;
}

export interface LokalnieMcpServerContext {
  readonly server: McpServer;
  readonly toolMode: LokalnieToolMode;
  readonly toolPrefix: string;
  readonly httpClient: LokalnieHttpClient;
  readonly authStorage: AuthStorage;
  readonly authManager: AuthManager;
  readonly adapter: LokalnieAdapter;
  readonly auctionsService: AuctionsService;
  readonly favoritesService: FavoritesService;
  destroy(): void;
}

/**
 * Builds MCP server instructions clearly separating public zero-auth tools
 * from authenticated account and session-setup tools.
 */
export function buildServerInstructions(toolMode: LokalnieToolMode, toolPrefix = ''): string {
  const prefix = normalizeToolPrefix(toolPrefix);

  if (toolMode === 'basic') {
    return [
      'Allegro Lokalnie MCP server (`basic` mode, 4 tools).',
      'No login required: ALL 4 exposed tools work publicly without authentication by default — call them directly:',
      `- ${prefix}search_listings_basic`,
      `- ${prefix}get_listing_details`,
      `- ${prefix}discover_ending_auctions`,
      `- ${prefix}get_bidding_status (uses anonymous SSR by default; automatically enriches if authenticated)`,
      `Batching tip: avoid firing multiple batched ${prefix}search_listings_basic calls in parallel against SSR targets — prefer a single \`queries[]\` call (with \`per_query_limit\`) or sequential calls so pacing is not saturated.`,
    ].join('\n');
  }

  return [
    'Allegro Lokalnie MCP server (`full` mode, 20 tools).',
    '',
    '1. Public / No login required (default — call directly without `login_*`):',
    `- ${prefix}search_listings_basic, ${prefix}search_listings, ${prefix}get_listing_details, ${prefix}get_seller_listings, ${prefix}get_similar_listings, ${prefix}suggest_locations_and_categories`,
    `- ${prefix}discover_ending_auctions, ${prefix}get_bidding_status (SSR fallback anonymous; auto-enriches if logged in)`,
    `- ${prefix}check_health, ${prefix}get_auth_status`,
    `- Batching tip: avoid firing multiple batched ${prefix}search_listings* calls in parallel against SSR targets — prefer one \`queries[]\` call (with \`per_query_limit\` / \`title_only\`) or sequential calls so SSR pacing is not saturated.`,
    '',
    `2. Account / Requires login (\`_ui_key\` via \`${prefix}login_complete\` or \`LOKALNIE_SESSION_COOKIE\`):`,
    `- ${prefix}list_favorites, ${prefix}add_favorite, ${prefix}remove_favorite, ${prefix}list_saved_searches, ${prefix}remove_saved_search`,
    `- ${prefix}list_my_bids, ${prefix}place_bid`,
    '',
    '3. Session setup (optional — only needed for account/login-required tools):',
    `- ${prefix}login_start, ${prefix}login_complete, ${prefix}logout`,
  ].join('\n');
}

/**
 * Instantiates a standalone `McpServer` or composes Allegro Lokalnie tools onto
 * a host `options.server` with optional `toolPrefix` and atomic rollback.
 */
export function createLokalnieMcpServer(
  options: LokalnieMcpServerOptions = {}
): LokalnieMcpServerContext {
  const toolMode = resolveToolMode(options.toolMode);
  const toolPrefix = normalizeToolPrefix(options.toolPrefix);

  if (options.server?.isConnected()) {
    throw new LokalnieError(
      'Cannot compose Allegro Lokalnie tools onto an McpServer that is already connected to a transport. Register tools before calling server.connect().',
      'INVALID_PARAMETERS'
    );
  }

  const defaultDomain = options.defaultDomain ?? DEFAULT_DOMAIN;
  const ownsHttpClient = !options.httpClient;
  const resolvedSessionRefreshProvider =
    options.sessionRefreshProvider ??
    options.httpClientConfig?.sessionRefreshProvider ??
    (ownsHttpClient ? createDefaultRefreshProviderFromEnv() : undefined);

  const httpClient =
    options.httpClient ??
    new LokalnieHttpClient({
      ...options.httpClientConfig,
      ...(options.proxyUrl !== undefined ? { proxyUrl: options.proxyUrl } : {}),
      ...(options.proxyResolver ? { proxyResolver: options.proxyResolver } : {}),
      ...(resolvedSessionRefreshProvider
        ? { sessionRefreshProvider: resolvedSessionRefreshProvider }
        : {}),
    });

  const authStorage = options.authStorage ?? new AuthStorage(options.authFilePath);
  const alertNotifier = options.alertNotifier ?? new SessionAlertNotifier();
  const authManager =
    options.authManager ??
    new AuthManager(httpClient, {
      storage: authStorage,
      alertNotifier,
    });
  const adapter =
    options.adapter ??
    new LokalnieAdapter({
      httpClient,
      defaultDomain,
      authManager,
    });
  const auctionsService =
    options.auctionsService ?? new AuctionsService({ adapter, httpClient, authManager });
  const favoritesService =
    options.favoritesService ?? new FavoritesService({ adapter, httpClient, authManager });

  const server =
    options.server ??
    new McpServer(
      {
        name: 'allegro-lokalnie-mcp',
        version: SERVER_VERSION,
      },
      {
        instructions: buildServerInstructions(toolMode, toolPrefix),
      }
    );

  const registeredHandles: RegisteredTool[] = [];
  const registrationTarget = options.server
    ? new Proxy(server, {
        get(target, prop, receiver) {
          if (prop === 'registerTool') {
            return ((...args: unknown[]) => {
              const handle = (target.registerTool as (...a: unknown[]) => RegisteredTool)(...args);
              registeredHandles.push(handle);
              return handle;
            }) as McpServer['registerTool'];
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      })
    : server;

  try {
    if (toolMode === 'basic') {
      // 4 zero-auth monitoring tools: search_listings_basic, get_listing_details,
      // discover_ending_auctions, get_bidding_status
      registerSearchTools(registrationTarget, adapter, { mode: 'basic', toolPrefix });
      registerAuctionTools(registrationTarget, auctionsService, { mode: 'basic', toolPrefix });
    } else {
      // 20 full v1 tools: 1 health + 6 search/browse + 4 auth + 5 favorites + 4 auctions
      registerHealthTools(
        registrationTarget,
        { httpClient, authStorage, toolMode, authManager },
        { toolPrefix }
      );
      registerSearchTools(registrationTarget, adapter, { mode: 'full', toolPrefix });
      registerAuthTools(registrationTarget, authManager, { toolPrefix });
      registerFavoritesTools(registrationTarget, favoritesService, { toolPrefix });
      registerAuctionTools(registrationTarget, auctionsService, { mode: 'full', toolPrefix });
    }
  } catch (error) {
    try {
      for (let i = registeredHandles.length - 1; i >= 0; i--) {
        registeredHandles[i]!.remove();
      }
    } finally {
      authManager.stopKeepAlive();
      if (ownsHttpClient) {
        httpClient.destroy();
      }
    }
    throw error;
  }

  if (options.enableKeepAlive !== false) {
    authManager.startKeepAlive(undefined, defaultDomain);
  }

  return {
    server,
    toolMode,
    toolPrefix,
    httpClient,
    authStorage,
    authManager,
    adapter,
    auctionsService,
    favoritesService,
    destroy: () => {
      authManager.stopKeepAlive();
      if (ownsHttpClient) {
        httpClient.destroy();
      }
    },
  };
}

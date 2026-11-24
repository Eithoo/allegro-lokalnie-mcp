/**
 * @fileoverview Leaf tool registration profile configuration for `allegro-lokalnie-mcp`.
 *
 * Kept dependency-free so `server.ts`, `health.tools.ts`, and `index.ts` form a strict DAG.
 */

/**
 * Tool registration profile:
 * - `'full'`: Registers all 20 v1 HTTP/SSR/GraphQL tools.
 * - `'basic'`: Registers 4 zero-auth read-only monitor tools (`search_listings_basic`,
 *   `get_listing_details`, `discover_ending_auctions`, `get_bidding_status`).
 */
export type LokalnieToolMode = 'full' | 'basic';

/**
 * Resolves the active `LokalnieToolMode` from an explicit value or `process.env.LOKALNIE_TOOL_MODE`.
 * Accepts `'basic'` or `'lite'` (case-insensitive) for basic mode; defaults to `'full'`.
 */
export function resolveToolMode(rawMode?: string): LokalnieToolMode {
  const effective = (rawMode ?? process.env.LOKALNIE_TOOL_MODE ?? 'full').trim().toLowerCase();
  if (effective === 'basic' || effective === 'lite') {
    return 'basic';
  }
  return 'full';
}

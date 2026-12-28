/**
 * @fileoverview MCP tool registrations for Allegro Lokalnie auction monitoring & guarded bidding.
 *
 * Exposes in `basic` mode (with 2 search tools = 4 total):
 * - `discover_ending_auctions` (zero-auth)
 * - `get_bidding_status` (zero-auth SSR fallback, upgrades when authenticated)
 *
 * Additional tools in `full` mode:
 * - `place_bid` (6-layer defense-in-depth guarded)
 * - `list_my_bids` (authenticated)
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DEFAULT_DOMAIN, resolveSingleDomain } from '../config/domains.js';
import type { LokalnieToolMode } from '../config/tool-mode.js';
import type { AuctionsService } from '../features/auctions.js';
import { extractDomainFromUrl } from '../utils/formatters.js';
import { executeToolHandler, normalizeToolPrefix, type RegisterToolsOptions } from './response.js';

export interface RegisterAuctionToolsOptions extends RegisterToolsOptions {
  mode?: LokalnieToolMode;
}

/**
 * Registers Allegro Lokalnie auction discovery, bidding status, bid history, and guarded bidding tools.
 */
export function registerAuctionTools(
  server: McpServer,
  auctionsService: AuctionsService,
  options: RegisterAuctionToolsOptions = {}
): void {
  const mode = options.mode ?? 'full';
  const prefix = normalizeToolPrefix(options.toolPrefix);

  server.registerTool(
    `${prefix}discover_ending_auctions`,
    {
      title: 'Discover Ending Auctions',
      description:
        '[No login required] Sweep across narrow 2-segment leaf categories (or search queries) to find active Allegro Lokalnie auctions (licytacja) closing soon within max_minutes_left, sorted soonest-ending first.',
      inputSchema: {
        category: z
          .union([z.number(), z.string()])
          .optional()
          .describe('Category preset (e.g. "gpus", "cpus", "laptops"), ID, or 2-segment path'),
        query: z.string().optional().describe('Optional keyword query alongside or instead of category'),
        domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
        max_minutes_left: z
          .number()
          .int()
          .min(1)
          .max(10_080)
          .default(120)
          .describe('Only return non-ended auctions ending within N minutes (default: 120)'),
        min_price: z.number().nonnegative().optional().describe('Minimum current price'),
        max_price: z.number().nonnegative().optional().describe('Maximum current price'),
        currency: z.string().optional().describe('Optional ISO 4217 currency code'),
        max_pages: z
          .number()
          .int()
          .min(1)
          .max(5)
          .default(3)
          .describe('Max 60-card SSR pages to sweep (1-5, default: 3)'),
        exclude_terms: z.array(z.string().min(1)).optional().describe('Exclude matching tokens'),
        require_all_terms: z
          .array(z.string().min(1))
          .optional()
          .describe('Require all tokens in title'),
        exclude_promoted: z.boolean().optional().describe('Filter out promoted auction cards'),
        limit: z.number().int().min(1).max(50).default(20).describe('Max auctions to return'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({
      category,
      query,
      domain,
      max_minutes_left,
      min_price,
      max_price,
      currency,
      max_pages,
      exclude_terms,
      require_all_terms,
      exclude_promoted,
      limit,
    }) =>
      executeToolHandler(() =>
        auctionsService.discoverEndingAuctions({
          category,
          query,
          domain: resolveSingleDomain(domain),
          maxMinutesLeft: max_minutes_left,
          minPrice: min_price,
          maxPrice: max_price,
          currency,
          maxPages: max_pages,
          excludeTerms: exclude_terms,
          requireAllTerms: require_all_terms,
          excludePromoted: exclude_promoted,
          limit,
        })
      )
  );

  server.registerTool(
    `${prefix}get_bidding_status`,
    {
      title: 'Get Bidding Status',
      description:
        '[No login required; auto-enriches if logged in] Retrieve current auction price, minimal next valid bid (+1.00 PLN or current price on 0 bids), bidder/bid counts, and exact end countdown via SSR fallback, automatically upgrading to GET /api/offers/biddings/{id} when authenticated.',
      inputSchema: {
        listing_id: z
          .string()
          .min(1)
          .describe('Auction offer UUID, slug, or https://allegrolokalnie.pl/oferta/<slug> URL'),
        domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ listing_id, domain }) =>
      executeToolHandler(() => {
        const effectiveDomain = extractDomainFromUrl(listing_id) ?? resolveSingleDomain(domain);
        return auctionsService.getBiddingStatus(listing_id, effectiveDomain);
      })
  );

  if (mode === 'full') {
    server.registerTool(
      `${prefix}place_bid`,
      {
        title: 'Place Auction Bid',
        description:
          '[Requires login] Guarded bid placement on an Allegro Lokalnie auction. Defaults to dry_run=true (simulates checks cleanly without spending money), requires max_price_limit_pln, skips if already winning (skip_if_winning=true), validates integer grosze increments, and requires LOKALNIE_ALLOW_LIVE_BIDDING=true for live PUT execution.',
        inputSchema: {
          listing_id: z
            .string()
            .min(1)
            .describe('Auction offer UUID, slug, or https://allegrolokalnie.pl/oferta/<slug> URL'),
          max_price_limit_pln: z
            .number()
            .positive()
            .describe('Hard maximum PLN budget ceiling (<= 2 decimal places)'),
          bid_amount_pln: z
            .number()
            .positive()
            .optional()
            .describe('Optional exact bid in PLN (defaults to minimalNextBidPln)'),
          skip_if_winning: z
            .boolean()
            .default(true)
            .describe('Do not outbid yourself when already highest bidder (default: true)'),
          dry_run: z
            .boolean()
            .default(true)
            .describe('When true (default), runs all safety checks without placing a real bid'),
          idempotency_key: z
            .string()
            .min(1)
            .optional()
            .describe('Optional deduplication key preventing accidental duplicate live bids'),
          domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({
        listing_id,
        max_price_limit_pln,
        bid_amount_pln,
        skip_if_winning,
        dry_run,
        idempotency_key,
        domain,
      }) =>
        executeToolHandler(() => {
          const effectiveDomain = extractDomainFromUrl(listing_id) ?? resolveSingleDomain(domain);
          return auctionsService.placeBid({
            listingId: listing_id,
            domain: effectiveDomain,
            maxPriceLimitPln: max_price_limit_pln,
            bidAmountPln: bid_amount_pln,
            skipIfWinning: skip_if_winning,
            dryRun: dry_run,
            idempotencyKey: idempotency_key,
          });
        })
    );

    server.registerTool(
      `${prefix}list_my_bids`,
      {
        title: 'List My Bids',
        description:
          "[Requires login] List the authenticated user's active auction bids (parses /konto/oferty/licytuje page 1) and won purchases (parses /konto/oferty/kupione page 1), slicing in memory by limit.",
        inputSchema: {
          include_won: z
            .boolean()
            .default(true)
            .describe('Include won/bought items from /konto/oferty/kupione (default: true)'),
          limit: z.number().int().min(1).max(50).default(20).describe('Max bid items to return'),
          domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ include_won, limit, domain }) =>
        executeToolHandler(() =>
          auctionsService.listMyBids({
            domain: resolveSingleDomain(domain),
            includeWon: include_won,
            limit,
          })
        )
    );
  }
}

/**
 * @fileoverview MCP tool registrations for authenticated Allegro Lokalnie
 * Favorites (Watchlist) and Saved Searches (`full` mode, 5 tools).
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DEFAULT_DOMAIN, resolveSingleDomain } from '../config/domains.js';
import type { FavoritesService } from '../features/favorites.js';
import { extractDomainFromUrl } from '../utils/formatters.js';
import { executeToolHandler, normalizeToolPrefix, type RegisterToolsOptions } from './response.js';

/**
 * Registers the 5 favorites and saved-search management tools on the MCP server instance.
 */
export function registerFavoritesTools(
  server: McpServer,
  favoritesService: FavoritesService,
  options: RegisterToolsOptions = {}
): void {
  const prefix = normalizeToolPrefix(options.toolPrefix);

  server.registerTool(
    `${prefix}list_favorites`,
    {
      title: 'List Favorites',
      description:
        "[Requires login] List the authenticated user's observed/favorited Allegro Lokalnie listings (parses /konto/oferty/obserwowane page 1 and slices in memory by offset/limit).",
      inputSchema: {
        domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
        limit: z.number().int().min(1).max(50).default(20).describe('Max observed listings (default: 20)'),
        offset: z.number().int().min(0).default(0).describe('Pagination offset (default: 0)'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ domain, limit, offset }) =>
      executeToolHandler(() =>
        favoritesService.listFavorites(resolveSingleDomain(domain), limit, offset)
      )
  );

  server.registerTool(
    `${prefix}add_favorite`,
    {
      title: 'Add Favorite',
      description: "[Requires login] Add an Allegro Lokalnie listing to the authenticated user's watchlist.",
      inputSchema: {
        listing_id: z
          .string()
          .min(1)
          .describe('Offer UUID, slug, or https://allegrolokalnie.pl/oferta/<slug> URL'),
        domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ listing_id, domain }) =>
      executeToolHandler(() => {
        const effectiveDomain = extractDomainFromUrl(listing_id) ?? resolveSingleDomain(domain);
        return favoritesService.addFavorite(listing_id, effectiveDomain);
      })
  );

  server.registerTool(
    `${prefix}remove_favorite`,
    {
      title: 'Remove Favorite',
      description: "[Requires login] Remove an Allegro Lokalnie listing from the authenticated user's watchlist.",
      inputSchema: {
        listing_id: z
          .string()
          .min(1)
          .describe('Offer UUID, slug, or https://allegrolokalnie.pl/oferta/<slug> URL'),
        domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ listing_id, domain }) =>
      executeToolHandler(() => {
        const effectiveDomain = extractDomainFromUrl(listing_id) ?? resolveSingleDomain(domain);
        return favoritesService.removeFavorite(listing_id, effectiveDomain);
      })
  );

  server.registerTool(
    `${prefix}list_saved_searches`,
    {
      title: 'List Saved Searches',
      description:
        "[Requires login] List the authenticated user's saved search subscriptions (parses /konto/wyszukiwania/obserwowane page 1 and slices in memory by offset/limit).",
      inputSchema: {
        domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
        limit: z.number().int().min(1).max(50).default(20).describe('Max saved searches (default: 20)'),
        offset: z.number().int().min(0).default(0).describe('Pagination offset (default: 0)'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ domain, limit, offset }) =>
      executeToolHandler(() =>
        favoritesService.listSavedSearches(resolveSingleDomain(domain), limit, offset)
      )
  );

  server.registerTool(
    `${prefix}remove_saved_search`,
    {
      title: 'Remove Saved Search',
      description:
        '[Requires login] Unfollow/remove an authenticated saved search subscription via GraphQL unfollowSearch.',
      inputSchema: {
        search_id: z.string().min(1).describe('Saved search BinaryId from list_saved_searches'),
        domain: z.string().default(DEFAULT_DOMAIN).describe('Allegro Lokalnie domain'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ search_id, domain }) =>
      executeToolHandler(() =>
        favoritesService.removeSavedSearch(search_id, resolveSingleDomain(domain))
      )
  );
}

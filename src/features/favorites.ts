/**
 * @fileoverview Authenticated Allegro Lokalnie Favorites (Watchlist) & Saved Searches service.
 */

import type { LokalnieAdapter } from '../adapters/lokalnie.js';
import type { AuthManager } from '../auth/manager.js';
import { DEFAULT_DOMAIN, type LokalnieDomain } from '../config/domains.js';
import type { LokalnieHttpClient } from '../http/client.js';
import { LokalnieApiError, LokalnieAuthError, LokalnieError, LokalnieWafError } from '../http/errors.js';
import { parseFollowedOffersHtml, parseSavedSearchesHtml } from '../parsers/account.parser.js';
import type { NormalizedFavoritesResult, NormalizedSavedSearch } from '../types/domain.js';
import { parseListingIdOrUrl } from '../utils/formatters.js';

const SET_FOLLOWING_MUTATION = `
mutation setFollowing($offerId: BinaryId!, $state: Boolean!) {
  setFollowing(offerId: $offerId, state: $state) {
    state
  }
}`.trim();

const UNFOLLOW_SEARCH_MUTATION = `
mutation unfollowSearch($followedSearchId: BinaryId!) {
  unfollowSearch(followedSearchId: $followedSearchId)
}`.trim();

interface GraphqlMutationResponse<TData = Record<string, unknown>> {
  data?: TData;
  errors?: Array<{ message: string }>;
}

export interface ToggleFavoriteResult<TDomain extends string = LokalnieDomain> {
  platform: 'allegro_lokalnie';
  domain: TDomain;
  listingId: string;
  favorited: boolean;
}

export interface ListSavedSearchesResult<TDomain extends string = LokalnieDomain> {
  platform: 'allegro_lokalnie';
  domain: TDomain;
  totalCount: number;
  returnedCount: number;
  searches: NormalizedSavedSearch[];
}

export interface RemoveSavedSearchResult<TDomain extends string = LokalnieDomain> {
  platform: 'allegro_lokalnie';
  domain: TDomain;
  searchId: string;
  removed: boolean;
}

/**
 * Manages Allegro Lokalnie watchlist items (`/konto/oferty/obserwowane`, `setFollowing`)
 * and saved search subscriptions (`/konto/wyszukiwania/obserwowane`, `unfollowSearch`).
 */
export class FavoritesService {
  private readonly adapter: LokalnieAdapter;
  private readonly httpClient: LokalnieHttpClient;
  private readonly authManager: AuthManager;

  constructor(options: {
    adapter: LokalnieAdapter;
    httpClient: LokalnieHttpClient;
    authManager: AuthManager;
  }) {
    this.adapter = options.adapter;
    this.httpClient = options.httpClient;
    this.authManager = options.authManager;
  }

  /**
   * Lists the authenticated user's observed listings from `/konto/oferty/obserwowane`.
   */
  public async listFavorites(
    domain: LokalnieDomain = DEFAULT_DOMAIN,
    limit = 20,
    offset = 0
  ): Promise<NormalizedFavoritesResult<LokalnieDomain>> {
    const safeLimit = Math.min(50, Math.max(1, limit));
    const safeOffset = Math.max(0, offset);

    const html = await this.authManager.fetchAuthenticatedHtml(
      `https://${domain}/konto/oferty/obserwowane`,
      domain
    );
    const allItems = parseFollowedOffersHtml(html, domain);
    const sliced = allItems.slice(safeOffset, safeOffset + safeLimit);

    return {
      platform: 'allegro_lokalnie',
      domain,
      totalCount: allItems.length,
      favorites: sliced,
    };
  }

  private async resolveOfferUuid(
    listingIdOrUrl: string,
    domain: LokalnieDomain
  ): Promise<{ offerId: string; domain: LokalnieDomain }> {
    const ident = parseListingIdOrUrl(listingIdOrUrl);
    const effectiveDomain = ident.detectedDomain ?? domain;
    if (ident.uuid) {
      return { offerId: ident.uuid, domain: effectiveDomain };
    }
    const { parsed } = await this.adapter.fetchAndParseOfferPage(listingIdOrUrl, effectiveDomain);
    if (!parsed.details.id) {
      throw new LokalnieError(
        `Could not resolve offer UUID for "${listingIdOrUrl}".`,
        'LISTING_NOT_FOUND'
      );
    }
    return { offerId: parsed.details.id, domain: effectiveDomain };
  }

  private async setFavoriteState(
    listingIdOrUrl: string,
    state: boolean,
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<ToggleFavoriteResult<LokalnieDomain>> {
    const ident = parseListingIdOrUrl(listingIdOrUrl);
    const targetDomain = ident.detectedDomain ?? domain;
    let resolved: { offerId: string; domain: LokalnieDomain } | undefined = ident.uuid
      ? { offerId: ident.uuid, domain: targetDomain }
      : undefined;

    return this.authManager.withAuthRetry(targetDomain, async () => {
      const csrfToken = await this.authManager.ensureCsrfToken(targetDomain);
      if (!resolved) {
        resolved = await this.resolveOfferUuid(listingIdOrUrl, targetDomain);
      }

      try {
        const gqlRes = await this.httpClient.requestJson<
          GraphqlMutationResponse<{ setFollowing?: { state?: boolean } | null }>
        >({
          url: `https://${resolved.domain}/mobile_api`,
          method: 'POST',
          domain: resolved.domain,
          followRedirect: false,
          manualRedirects: false,
          json: {
            operationName: 'setFollowing',
            query: SET_FOLLOWING_MUTATION,
            variables: {
              offerId: resolved.offerId,
              state,
            },
          },
          headers: {
            'X-CSRF-Token': csrfToken,
            Accept: 'application/json',
          },
        });

        if (!gqlRes.errors?.length && gqlRes.data?.setFollowing !== undefined) {
          return {
            platform: 'allegro_lokalnie',
            domain: resolved.domain,
            listingId: resolved.offerId,
            favorited: gqlRes.data.setFollowing?.state ?? state,
          };
        }
      } catch (error) {
        if (error instanceof LokalnieWafError || error instanceof LokalnieAuthError) {
          throw error;
        }
        if (
          error instanceof LokalnieApiError &&
          (error.statusCode === 401 ||
            error.statusCode === 403 ||
            (error.statusCode >= 300 && error.statusCode < 400))
        ) {
          throw new LokalnieAuthError(
            `Authentication failed while updating watchlist via /mobile_api (HTTP ${error.statusCode}).`,
            { cause: error }
          );
        }
        // Fall through to verified REST endpoint fallback on non-auth/non-WAF failure
      }

      try {
        const restRes = await this.httpClient.requestJson<{ state?: boolean }>({
          url: `https://${resolved.domain}/api/offers/${resolved.offerId}/follow`,
          method: 'PUT',
          domain: resolved.domain,
          followRedirect: false,
          manualRedirects: false,
          json: { state },
          headers: {
            'X-CSRF-Token': csrfToken,
            Accept: 'application/json',
          },
        });

        return {
          platform: 'allegro_lokalnie',
          domain: resolved.domain,
          listingId: resolved.offerId,
          favorited: typeof restRes?.state === 'boolean' ? restRes.state : state,
        };
      } catch (error) {
        if (
          error instanceof LokalnieApiError &&
          (error.statusCode === 401 ||
            error.statusCode === 403 ||
            (error.statusCode >= 300 && error.statusCode < 400))
        ) {
          throw new LokalnieAuthError(
            `Authentication failed while updating watchlist via REST fallback (HTTP ${error.statusCode}).`,
            { cause: error }
          );
        }
        throw error;
      }
    });
  }

  public async addFavorite(
    listingIdOrUrl: string,
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<ToggleFavoriteResult<LokalnieDomain>> {
    return this.setFavoriteState(listingIdOrUrl, true, domain);
  }

  public async removeFavorite(
    listingIdOrUrl: string,
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<ToggleFavoriteResult<LokalnieDomain>> {
    return this.setFavoriteState(listingIdOrUrl, false, domain);
  }

  /**
   * Lists saved searches from `/konto/wyszukiwania/obserwowane`.
   */
  public async listSavedSearches(
    domain: LokalnieDomain = DEFAULT_DOMAIN,
    limit = 20,
    offset = 0
  ): Promise<ListSavedSearchesResult<LokalnieDomain>> {
    const safeLimit = Math.min(50, Math.max(1, limit));
    const safeOffset = Math.max(0, offset);

    const html = await this.authManager.fetchAuthenticatedHtml(
      `https://${domain}/konto/wyszukiwania/obserwowane`,
      domain
    );
    const allSearches = parseSavedSearchesHtml(html, domain);
    const sliced = allSearches.slice(safeOffset, safeOffset + safeLimit);

    return {
      platform: 'allegro_lokalnie',
      domain,
      totalCount: allSearches.length,
      returnedCount: sliced.length,
      searches: sliced,
    };
  }

  /**
   * Unfollows/removes a saved search subscription via GraphQL `unfollowSearch`.
   */
  public async removeSavedSearch(
    searchId: string,
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<RemoveSavedSearchResult<LokalnieDomain>> {
    const trimmedId = searchId.trim();
    if (!trimmedId) {
      throw new LokalnieError('Saved search ID cannot be empty.', 'INVALID_PARAMETERS');
    }

    return this.authManager.withAuthRetry(domain, async () => {
      const csrfToken = await this.authManager.ensureCsrfToken(domain);

      let gqlRes: GraphqlMutationResponse<{ unfollowSearch?: boolean | null }>;
      try {
        gqlRes = await this.httpClient.requestJson<
          GraphqlMutationResponse<{ unfollowSearch?: boolean | null }>
        >({
          url: `https://${domain}/mobile_api`,
          method: 'POST',
          domain,
          followRedirect: false,
          manualRedirects: false,
          json: {
            operationName: 'unfollowSearch',
            query: UNFOLLOW_SEARCH_MUTATION,
            variables: { followedSearchId: trimmedId },
          },
          headers: {
            'X-CSRF-Token': csrfToken,
            Accept: 'application/json',
          },
        });
      } catch (error) {
        if (
          error instanceof LokalnieApiError &&
          (error.statusCode === 401 ||
            error.statusCode === 403 ||
            (error.statusCode >= 300 && error.statusCode < 400))
        ) {
          throw new LokalnieAuthError(
            `Authentication failed while removing saved search via /mobile_api (HTTP ${error.statusCode}).`,
            { cause: error }
          );
        }
        throw error;
      }

      if (gqlRes.errors && gqlRes.errors.length > 0) {
        throw new LokalnieError(
          `Failed to remove saved search "${trimmedId}": ${gqlRes.errors.map((e) => e.message).join('; ')}`,
          'UPSTREAM_API_ERROR'
        );
      }

      return {
        platform: 'allegro_lokalnie',
        domain,
        searchId: trimmedId,
        removed: gqlRes.data?.unfollowSearch !== false,
      };
    });
  }
}

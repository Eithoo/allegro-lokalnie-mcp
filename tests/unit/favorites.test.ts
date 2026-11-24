import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LokalnieAdapter } from '../../src/adapters/lokalnie.js';
import { AuthManager } from '../../src/auth/manager.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { FavoritesService } from '../../src/features/favorites.js';
import { LokalnieHttpClient, type HttpRequester } from '../../src/http/client.js';
import { LokalnieAuthError } from '../../src/http/errors.js';
import { registerFavoritesTools } from '../../src/tools/favorites.tools.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

async function readFixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES_DIR, name), 'utf-8');
}

describe('Milestone 5 — FavoritesService & Saved Searches', () => {
  const createdClients: LokalnieHttpClient[] = [];
  let tempDir: string;

  const createService = async (requester: HttpRequester) => {
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-fav-'));
    const http = new LokalnieHttpClient({
      requester,
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
    });
    createdClients.push(http);
    const storage = new AuthStorage(path.join(tempDir, 'auth.json'));
    const auth = new AuthManager(http, storage);
    const adapter = new LokalnieAdapter({ httpClient: http, authManager: auth });
    const service = new FavoritesService({ adapter, httpClient: http, authManager: auth });
    return { http, storage, auth, service };
  };

  afterEach(async () => {
    delete process.env.LOKALNIE_SESSION_COOKIE;
    while (createdClients.length > 0) {
      createdClients.pop()?.destroy();
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('lists favorites & saved searches from real /konto/* fixtures and rejects unauthenticated calls', async () => {
    const obsHtml = await readFixture('konto-obserwowane.html');
    const searchesHtml = await readFixture('konto-wyszukiwania-obserwowane.html');

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 200, headers: {}, body: obsHtml };
      }
      if (url.includes('/konto/wyszukiwania/obserwowane')) {
        return { statusCode: 200, headers: {}, body: searchesHtml };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const { service, auth } = await createService(requester);
    await expect(service.listFavorites()).rejects.toThrow(LokalnieAuthError);

    await auth.completeLogin('_ui_key=SFMyNTY.fav.tok', 'allegrolokalnie.pl');
    const favs = await service.listFavorites('allegrolokalnie.pl', 10, 0);
    expect(favs.totalCount).toBeGreaterThan(0);
    expect(favs.favorites[0]?.adId).toBe('00000000-0000-0000-0000-000000000501');
    expect(favs.favorites[0]?.listing?.location.city).toBe('Warszawa');
    expect(favs.favorites[0]?.listing?.price.amount).toBe(399);
    expect(favs.favorites[0]?.listing?.price.previousAmount).toBe(444);
    expect(favs.favorites[0]?.listing?.endingAt).toBe('2026-11-28T08:06:52.346267Z');

    const saved = await service.listSavedSearches('allegrolokalnie.pl', 10, 0);
    expect(saved.totalCount).toBe(0);
    expect(saved.searches).toEqual([]);

    // Revoked server-side session redirecting /konto/* -> /logowanie raises LokalnieAuthError instead of []
    requester.mockResolvedValueOnce({
      statusCode: 302,
      headers: { location: '/logowanie' },
      body: '',
    });
    await expect(service.listFavorites('allegrolokalnie.pl', 10, 0)).rejects.toThrow(
      LokalnieAuthError
    );
  });

  it('adds/removes favorites via GraphQL setFollowing with REST fallback, and unfollows searches via MCP', async () => {
    const obsHtml = await readFixture('konto-obserwowane.html');
    const offerHtml = await readFixture('oferta-buy-now.html');

    let restFallbackCalled = false;
    let unfollowSearchVar: string | undefined;

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/konto/oferty/obserwowane')) {
        return { statusCode: 200, headers: {}, body: obsHtml };
      }
      if (url.includes('/oferta/')) {
        return { statusCode: 200, headers: {}, body: offerHtml };
      }
      if (url.endsWith('/mobile_api')) {
        const body = JSON.parse(String(opts.body ?? '{}')) as {
          operationName?: string;
          variables?: Record<string, unknown>;
        };
        if (body.operationName === 'setFollowing') {
          if (body.variables?.state === false) {
            return {
              statusCode: 200,
              headers: {},
              body: JSON.stringify({ errors: [{ message: 'temporary gql error' }] }),
            };
          }
          return {
            statusCode: 200,
            headers: {},
            body: JSON.stringify({ data: { setFollowing: { state: true } } }),
          };
        }
        if (body.operationName === 'unfollowSearch') {
          unfollowSearchVar = String(body.variables?.followedSearchId);
          return { statusCode: 200, headers: {}, body: JSON.stringify({ data: { unfollowSearch: true } }) };
        }
      }
      if (url.includes('/api/offers/') && url.endsWith('/follow')) {
        restFallbackCalled = true;
        return { statusCode: 200, headers: {}, body: JSON.stringify({ state: false }) };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const { service, auth } = await createService(requester);
    await auth.completeLogin('_ui_key=SFMyNTY.fav.tok', 'allegrolokalnie.pl');

    const server = new McpServer({ name: 'fav-test', version: '0.1.0' });
    registerFavoritesTools(server, service, { toolPrefix: 'al_' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'fav-client', version: '0.1.0' });
    await Promise.all([server.connect(sT), client.connect(cT)]);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        'al_add_favorite',
        'al_list_favorites',
        'al_list_saved_searches',
        'al_remove_favorite',
        'al_remove_saved_search',
      ]);

      const addRes = await client.callTool({
        name: 'al_add_favorite',
        arguments: { listing_id: 'lenovo-thinkpad-t450s-14-hd-i55200u-12gb-ram-sd-256gb' },
      });
      expect(JSON.parse((addRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        favorited: true,
      });

      const remRes = await client.callTool({
        name: 'al_remove_favorite',
        arguments: { listing_id: '00000000-0000-0000-0000-000000000501' },
      });
      expect(restFallbackCalled).toBe(true);
      expect(JSON.parse((remRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        favorited: false,
      });

      const unfollowRes = await client.callTool({
        name: 'al_remove_saved_search',
        arguments: { search_id: 'saved-search-123' },
      });
      expect(unfollowSearchVar).toBe('saved-search-123');
      expect(JSON.parse((unfollowRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        removed: true,
      });
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
});

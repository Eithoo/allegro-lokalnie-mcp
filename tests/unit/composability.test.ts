import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AuctionsService,
  AuthManager,
  AuthStorage,
  createLokalnieMcpServer,
  FavoritesService,
  LokalnieAdapter,
  LokalnieError,
  LokalnieHttpClient,
  type HttpRequester,
  type LokalniePlatform,
} from '../../src/index.js';

describe('Milestone 7 — Multi-Platform & Library Composability', () => {
  let tempDir: string;
  const contextsToDestroy: Array<() => void> = [];

  afterEach(async () => {
    while (contextsToDestroy.length > 0) {
      contextsToDestroy.pop()?.();
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('composes all 20 Allegro Lokalnie tools onto a host McpServer with toolPrefix alongside external platform tools', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalnie-comp-'));
    const authPath = path.join(tempDir, 'auth.json');
    const hostServer = new McpServer({ name: '4-platform-host', version: '1.0.0' });

    hostServer.registerTool(
      'olx_search_listings_basic',
      {
        title: 'OLX Mock Tool',
        description: 'Existing OLX tool on host server',
        inputSchema: { query: z.string() },
      },
      async ({ query }) => ({
        content: [{ type: 'text', text: JSON.stringify({ platform: 'olx', query }) }],
      })
    );

    const mockReq = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: '<html></html>',
    });

    const ctx = createLokalnieMcpServer({
      server: hostServer,
      toolPrefix: 'al_',
      authFilePath: authPath,
      httpClientConfig: { requester: mockReq, baseRetryDelayMs: 0 },
    });
    contextsToDestroy.push(() => ctx.destroy());

    const platformTag: LokalniePlatform = 'allegro_lokalnie';
    expect(platformTag).toBe('allegro_lokalnie');
    expect(ctx.server).toBe(hostServer);
    expect(ctx.adapter).toBeInstanceOf(LokalnieAdapter);
    expect(ctx.authManager).toBeInstanceOf(AuthManager);
    expect(ctx.authStorage).toBeInstanceOf(AuthStorage);
    expect(ctx.auctionsService).toBeInstanceOf(AuctionsService);
    expect(ctx.favoritesService).toBeInstanceOf(FavoritesService);
    expect(ctx.httpClient).toBeInstanceOf(LokalnieHttpClient);

    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await hostServer.connect(serverT);
    const client = new Client({ name: 'multi-client', version: '1.0.0' });
    await client.connect(clientT);

    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name);
      expect(names).toContain('olx_search_listings_basic');
      expect(names.filter((n) => n.startsWith('al_'))).toHaveLength(20);
      expect(names).toHaveLength(21);

      const healthRes = await client.callTool({ name: 'al_check_health', arguments: {} });
      expect(JSON.parse((healthRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        status: 'ok',
      });
    } finally {
      await client.close().catch(() => undefined);
      await hostServer.close().catch(() => undefined);
    }
  });

  it('performs atomic rollback on registration name collision and rejects already-connected servers', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalnie-rb-'));
    const authPath = path.join(tempDir, 'auth.json');
    const hostServer = new McpServer({ name: 'collision-host', version: '1.0.0' });

    // Pre-register a colliding tool midway through registration order (favorites or auctions)
    hostServer.registerTool(
      'al_place_bid',
      {
        title: 'Existing colliding tool',
        description: 'Pre-existing tool to test atomic rollback',
        inputSchema: {},
      },
      async () => ({ content: [{ type: 'text', text: 'existing' }] })
    );

    expect(() =>
      createLokalnieMcpServer({
        server: hostServer,
        toolPrefix: 'al_',
        authFilePath: authPath,
      })
    ).toThrow();

    // Only the pre-existing tool should remain on hostServer!
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await hostServer.connect(serverT);
    const client = new Client({ name: 'rb-client', version: '1.0.0' });
    await client.connect(clientT);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(['al_place_bid']);

      // Cannot compose onto an already connected McpServer
      expect(() =>
        createLokalnieMcpServer({
          server: hostServer,
          toolPrefix: 'second_',
          authFilePath: authPath,
        })
      ).toThrow(LokalnieError);
    } finally {
      await client.close().catch(() => undefined);
    }

    await hostServer.close().catch(() => undefined);
  });
});

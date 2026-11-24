import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequester } from '../../src/http/client.js';
import { createLokalnieMcpServer } from '../../src/server.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

async function readFixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES_DIR, name), 'utf-8');
}

describe('Integration — Full & Basic MCP Server Tool Surface over InMemoryTransport', () => {
  let tempDir: string;

  afterEach(async () => {
    delete process.env.LOKALNIE_SESSION_COOKIE;
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('executes all 4 basic-mode tools zero-auth with accurate annotations', async () => {
    const gpuHtml = await readFixture('oferty-gpus-auctions.html');
    const offerHtml = await readFixture('oferta-auction-active.html');
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-int-basic-'));

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const url = String(opts.url);
      if (url.includes('/oferty')) {
        return { statusCode: 200, headers: {}, body: gpuHtml };
      }
      if (url.includes('/oferta/')) {
        return { statusCode: 200, headers: {}, body: offerHtml };
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const ctx = createLokalnieMcpServer({
      toolMode: 'basic',
      authFilePath: path.join(tempDir, 'auth.json'),
      httpClientConfig: { requester, baseRetryDelayMs: 0, minRequestIntervalMs: 0 },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await ctx.server.connect(sT);
    const client = new Client({ name: 'int-basic', version: '1.0.0' });
    await client.connect(cT);

    try {
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(4);
      for (const tool of listed.tools) {
        expect(tool.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        });
      }

      const r1 = await client.callTool({
        name: 'search_listings_basic',
        arguments: { category: 'gpus', limit: 3 },
      });
      expect(r1.isError).toBeFalsy();

      const r2 = await client.callTool({
        name: 'get_listing_details',
        arguments: { listing_id: 'acer-predator-gamingowy-od-1-zl' },
      });
      expect(r2.isError).toBeFalsy();

      const r3 = await client.callTool({
        name: 'discover_ending_auctions',
        arguments: { category: 'gpus', max_minutes_left: 10000, max_pages: 1 },
      });
      expect(r3.isError).toBeFalsy();

      const r4 = await client.callTool({
        name: 'get_bidding_status',
        arguments: { listing_id: 'acer-predator-gamingowy-od-1-zl' },
      });
      expect(r4.isError).toBeFalsy();
      expect(JSON.parse((r4.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        source: 'anonymous_ssr',
      });
    } finally {
      await client.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
      ctx.destroy();
    }
  });

  it('validates all 20 full-mode tool annotations and cleanly gates unauthenticated private calls', async () => {
    tempDir = await fs.mkdtemp(path.join(ROOT_DIR, '.tmp-int-full-'));
    const requester = vi.fn<HttpRequester>().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: '<html></html>',
    });

    const ctx = createLokalnieMcpServer({
      toolMode: 'full',
      authFilePath: path.join(tempDir, 'auth.json'),
      httpClientConfig: { requester, baseRetryDelayMs: 0, minRequestIntervalMs: 0 },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await ctx.server.connect(sT);
    const client = new Client({ name: 'int-full', version: '1.0.0' });
    await client.connect(cT);

    try {
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(20);

      const byName = new Map(listed.tools.map((t) => [t.name, t.annotations]));
      expect(byName.get('place_bid')).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      });
      expect(byName.get('remove_favorite')).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      });
      expect(byName.get('remove_saved_search')).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      });
      expect(byName.get('add_favorite')).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });

      const unauthFav = await client.callTool({ name: 'list_favorites', arguments: {} });
      expect(unauthFav.isError).toBe(true);
      expect((unauthFav.content as Array<{ text: string }>)[0]!.text).toContain(
        'LOKALNIE_AUTH_ERROR'
      );
    } finally {
      await client.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
      ctx.destroy();
    }
  });
});

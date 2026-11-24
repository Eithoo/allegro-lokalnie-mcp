import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LokalnieAdapter } from '../../src/adapters/lokalnie.js';
import { AuthManager } from '../../src/auth/manager.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { AuctionsService } from '../../src/features/auctions.js';
import {
  createSafeDnsLookup,
  LokalnieHttpClient,
  validateImageUrl,
  validateResolvedHostIps,
  type DnsLookupFn,
  type HttpRequester,
} from '../../src/http/client.js';
import { LokalnieApiError, LokalnieAuthError, LokalnieError } from '../../src/http/errors.js';
import {
  normalizeSellerHandle,
  parseListingIdOrUrl,
  redactSensitiveText,
  validateLokalnieHttpsUrl,
} from '../../src/utils/formatters.js';

describe('Milestone 7 — Security, SSRF, Redaction & Bidding Policy Hardening', () => {
  const originalEnv = { ...process.env };
  const clients: LokalnieHttpClient[] = [];
  let tempDir: string;

  afterEach(async () => {
    process.env = { ...originalEnv };
    while (clients.length > 0) {
      clients.pop()?.destroy();
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('blocks SSRF/off-domain/credential/port URLs and dangerous slugs before issuing HTTP calls', async () => {
    const req = vi.fn<HttpRequester>();
    const http = new LokalnieHttpClient({ requester: req, baseRetryDelayMs: 0 });
    clients.push(http);
    const adapter = new LokalnieAdapter({ httpClient: http });

    const dangerousUrls = [
      'http://127.0.0.1:8080/oferta/test',
      'https://169.254.169.254/latest/meta-data/',
      'https://evil.example/oferta/test',
      'http://allegrolokalnie.pl/oferta/test',
      'https://user:pass@allegrolokalnie.pl/oferta/test',
      'https://allegrolokalnie.pl:8443/oferta/test',
      'https://allegrolokalnie.pl.attacker.com/oferta/test',
    ];

    for (const bad of dangerousUrls) {
      expect(() => validateLokalnieHttpsUrl(bad)).toThrow(LokalnieError);
      await expect(adapter.getListingDetails(bad)).rejects.toMatchObject({
        code: 'INVALID_LISTING_URL',
      });
    }

    const badSlugs = ['../../etc/passwd', '//evil.example/foo', 'slug\\back', 'a/b/c'];
    for (const badSlug of badSlugs) {
      expect(() => parseListingIdOrUrl(badSlug)).toThrow(LokalnieError);
    }

    expect(() => normalizeSellerHandle('https://evil.example/uzytkownik/test')).toThrow(LokalnieError);
    expect(() => validateImageUrl('https://[::ffff:127.0.0.1]/pic.jpg')).toThrow(LokalnieError);
    expect(req).not.toHaveBeenCalled();
  });

  it('rejects private/loopback/link-local DNS resolution and IPv6-mapped IPv4 addresses', async () => {
    const privateIps = ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.10', '169.254.169.254', '::1', 'fc00::1', '::ffff:10.0.0.1'];

    for (const ip of privateIps) {
      const family: 4 | 6 = ip.includes(':') ? 6 : 4;
      await expect(
        validateResolvedHostIps('https://a.allegroimg.com/img.jpg', async () => [{ address: ip, family }])
      ).rejects.toThrow(LokalnieError);

      const baseLookup: DnsLookupFn = ((_host: string, _opts: unknown, cb: (...a: unknown[]) => void) => {
        cb(null, [{ address: ip, family }]);
      }) as unknown as DnsLookupFn;
      const safeLookup = createSafeDnsLookup(baseLookup);

      await expect(
        new Promise((resolve, reject) => {
          (safeLookup as unknown as (h: string, o: unknown, cb: (e: Error | null, r?: unknown) => void) => void)(
            'a.allegroimg.com',
            { all: true },
            (err, res) => (err ? reject(err) : resolve(res))
          );
        })
      ).rejects.toThrow(LokalnieError);
    }
  });

  it('redacts proxy credentials, percent-encoded passwords, _ui_key, SFMyNTY, and CSRF tokens', () => {
    const proxy = 'http://alice:p%40ss%2Fword!@proxy.internal:8443';
    const raw = `Request to https://allegrolokalnie.pl via ${proxy} (raw p@ss/word!) Cookie: _ui_key=SFMyNTY.secret.sig X-CSRF-Token: topsecret-csrf-123`;
    const redacted = redactSensitiveText(raw, proxy);

    expect(redacted).not.toContain('p@ss/word!');
    expect(redacted).not.toContain('p%40ss%2Fword!');
    expect(redacted).not.toContain('secret.sig');
    expect(redacted).not.toContain('topsecret-csrf-123');

    const apiErr = new LokalnieApiError(
      `Failed via ${proxy}`,
      500,
      `https://user:pass99@allegrolokalnie.pl/api?token=SFMyNTY.leak.tok`,
      '_ui_key=SFMyNTY.leak.tok'
    );
    const json = JSON.stringify(apiErr.toJSON());
    expect(json).not.toContain('pass99');
    expect(json).not.toContain('leak.tok');
  });

  it('enforces restrictive 0o600 permissions on auth.json and rejects unauthenticated/over-limit bids', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalnie-sec-'));
    const authPath = path.join(tempDir, 'nested', 'auth.json');
    const storage = new AuthStorage(authPath);

    await storage.saveSession({
      domain: 'allegrolokalnie.pl',
      cookies: { _ui_key: 'SFMyNTY.tok.sig' },
      userId: '00000000-0000-0000-0000-000000000001',
      obtainedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    const stat = await fs.stat(authPath);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o777).toBe(0o600);
    }

    const req = vi.fn<HttpRequester>();
    const http = new LokalnieHttpClient({ requester: req, baseRetryDelayMs: 0 });
    clients.push(http);
    const auth = new AuthManager(http, storage);
    const adapter = new LokalnieAdapter({ httpClient: http, authManager: auth });
    const auctions = new AuctionsService({ adapter, httpClient: http, authManager: auth });

    // Even before touching network, sub-grosz precision fails immediately
    await expect(
      auctions.placeBid({ listingId: 'test-offer', maxPriceLimitPln: 12.345 })
    ).rejects.toThrow(LokalnieError);
    expect(req).not.toHaveBeenCalled();

    // Unauthenticated live or dry bid cannot succeed
    delete process.env.LOKALNIE_ALLOW_LIVE_BIDDING;
    await storage.clearDomain('allegrolokalnie.pl');
    await expect(
      auctions.placeBid({ listingId: 'test-offer', maxPriceLimitPln: 50, dryRun: false })
    ).rejects.toThrow(LokalnieAuthError);
  });
});

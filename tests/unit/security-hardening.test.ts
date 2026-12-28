import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LokalnieAdapter } from '../../src/adapters/lokalnie.js';
import { SessionAlertNotifier, validateAlertWebhookUrl } from '../../src/auth/alerts.js';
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
  validateLokalnieHttpsUrl,
} from '../../src/utils/formatters.js';
import { maskProxyUrl, redactSensitiveText, sanitizeLogText } from '../../src/utils/redact.js';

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

  it.each([
    {
      name: 'user:pass@host',
      input: 'http://alice:s3cr3t@proxy.internal:8080',
      expected: 'http://alice:***@proxy.internal:8080/',
    },
    {
      name: 'username-only token',
      input: 'http://token@proxy:8080',
      expected: 'http://***@proxy:8080/',
    },
    {
      name: 'password-only',
      input: 'http://:secret@proxy:8080',
      expected: 'http://:***@proxy:8080/',
    },
    {
      name: 'malformed URL with user:pass and invalid host whitespace',
      input: 'http://alice:secret@proxy host:8080',
      expected: 'http://alice:***@proxy host:8080',
    },
    {
      name: 'malformed URL with username-only token',
      input: 'http://token@bad proxy:8080',
      expected: 'http://***@bad proxy:8080',
    },
    {
      name: 'malformed URL with password-only',
      input: 'http://:secret@bad proxy:8080',
      expected: 'http://:***@bad proxy:8080',
    },
    {
      name: 'schemeless user:pass@host (non-scheme username)',
      input: 'alice_user:secret@proxy.internal:8080',
      expected: 'alice_user:***@proxy.internal:8080',
    },
    {
      name: 'schemeless :pass@host',
      input: ':secret@proxy.internal:8080',
      expected: ':***@proxy.internal:8080',
    },
    {
      name: 'schemeless token@host',
      input: 'token@proxy.internal:8080',
      expected: '***@proxy.internal:8080',
    },
  ])('maskProxyUrl masks $name', ({ input, expected }) => {
    expect(maskProxyUrl(input)).toBe(expected);
  });

  it('redactSensitiveText redacts headers, JSON secrets, OAuth/JWT parity patterns, Allegro tokens, and decoded proxy credentials while preserving query emails', () => {
    const rawHeaders = [
      'Authorization: Bearer header-secret-token-123',
      'Proxy-Authorization: Basic dXNlcjpwYXNzd29yZA==',
      'Cookie: _ui_key=SFMyNTY.cookie.sig; wdctx=w1',
      'Set-Cookie: _cmuid=cmuid-secret-1; Path=/; HttpOnly',
      'Standalone Bearer standaloneToken1234 and Basic c2VjcmV0VG9rZW4=',
    ].join('\n');
    const redactedHeaders = redactSensitiveText(rawHeaders);
    expect(redactedHeaders).toContain('Authorization: ***');
    expect(redactedHeaders).toContain('Proxy-Authorization: ***');
    expect(redactedHeaders).toContain('Cookie: ***');
    expect(redactedHeaders).toContain('Set-Cookie: ***');
    expect(redactedHeaders).toContain('Bearer ***');
    expect(redactedHeaders).toContain('Basic ***');
    expect(redactedHeaders).not.toContain('header-secret-token-123');
    expect(redactedHeaders).not.toContain('dXNlcjpwYXNzd29yZA==');
    expect(redactedHeaders).not.toContain('cookie.sig');
    expect(redactedHeaders).not.toContain('cmuid-secret-1');
    expect(redactedHeaders).not.toContain('standaloneToken1234');
    expect(redactedHeaders).not.toContain('c2VjcmV0VG9rZW4=');

    const jsonPayload = JSON.stringify({
      cookie: '_ui_key=secret-cookie',
      'set-cookie': '_cmuid=secret-set-cookie',
      authorization: 'Bearer json-auth-secret',
      'proxy-authorization': 'Basic json-proxy-secret',
      _ui_key: 'ui-json-secret',
      wdctx: 'wdctx-json-secret',
      _cmuid: 'cmuid-json-secret',
      _csrf_token: 'csrf-json-secret',
      access_token: 'olx-at-1',
      refresh_token: 'olx-rt-1',
      id_token: 'olx-it-1',
      client_secret: 'olx-cs-1',
      code_verifier: 'olx-cv-1',
      accessToken: 'olx-at-2',
      refreshToken: 'olx-rt-2',
    });
    const redactedJson = redactSensitiveText(jsonPayload);
    for (const secret of [
      'secret-cookie',
      'secret-set-cookie',
      'json-auth-secret',
      'json-proxy-secret',
      'ui-json-secret',
      'wdctx-json-secret',
      'cmuid-json-secret',
      'csrf-json-secret',
      'olx-at-1',
      'olx-rt-1',
      'olx-it-1',
      'olx-cs-1',
      'olx-cv-1',
      'olx-at-2',
      'olx-rt-2',
    ]) {
      expect(redactedJson).not.toContain(secret);
    }

    const oauthAndJwt =
      'https://allegrolokalnie.pl/cb?code=oauthFirst123&state=ok ' +
      'https://allegrolokalnie.pl/cb?state=ok&code=oauthSecond456#done ' +
      'access_token=q_at&refresh_token=q_rt&id_token=q_it&client_secret=q_cs&code_verifier=q_cv&accessToken=q_at2&refreshToken=q_rt2 ' +
      'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sigPart12345 ' +
      '_ui_key=rawUiKey; wdctx=rawWdctx; _cmuid=rawCmuid; X-CSRF-Token: rawCsrf; SFMyNTY.rawPayload.rawSig';
    const redactedOAuth = redactSensitiveText(oauthAndJwt);
    expect(redactedOAuth).toContain('?code=***&state=ok');
    expect(redactedOAuth).toContain('&code=***#done');
    expect(redactedOAuth).toContain('eyJ***.***');
    expect(redactedOAuth).toContain('_ui_key=***');
    expect(redactedOAuth).toContain('wdctx=***');
    expect(redactedOAuth).toContain('_cmuid=***');
    expect(redactedOAuth).toContain('X-CSRF-Token: ***');
    expect(redactedOAuth).toContain('SFMyNTY.***');
    for (const secret of [
      'oauthFirst123',
      'oauthSecond456',
      'q_at',
      'q_rt',
      'q_it',
      'q_cs',
      'q_cv',
      'q_at2',
      'q_rt2',
      'sigPart12345',
      'rawUiKey',
      'rawWdctx',
      'rawCmuid',
      'rawCsrf',
      'rawPayload',
    ]) {
      expect(redactedOAuth).not.toContain(secret);
    }

    // Username-only proxyUrl percent-decoding + query email false-positive guard
    const tokenProxy = 'http://tok%2Bsecret%3D1@proxy.internal:8443';
    const tokenLog = `Proxy ${tokenProxy} failed for raw tok+secret=1 and encoded tok%2Bsecret%3D1`;
    const redactedTokenLog = redactSensitiveText(tokenLog, tokenProxy);
    expect(redactedTokenLog).toContain('http://***@proxy.internal:8443');
    expect(redactedTokenLog).not.toContain('tok+secret=1');
    expect(redactedTokenLog).not.toContain('tok%2Bsecret%3D1');

    expect(redactSensitiveText('https://example.com?email=a@b.com')).toBe(
      'https://example.com?email=a@b.com'
    );
    expect(redactSensitiveText('https://example.com/profile?contact=alice@example.org#top')).toBe(
      'https://example.com/profile?contact=alice@example.org#top'
    );
  });

  it('sanitizeLogText strips ANSI CSI/OSC/2-byte ESC sequences, redacts before newline flattening, and replaces C0/DEL control chars', () => {
    const rawLog =
      '\u001b[31mCookie: _ui_key=cookieSecretVal\r\n' +
      'Authorization: Bearer bearerSecret1234\n' +
      '\u001b]0;spoofedWindowTitle\u0007' +
      '\u001b]8;;https://evil.example\u001b\\' +
      '\u001bM\tSAFE_VISIBLE_LINE\u0000\u001f\u007f';

    const sanitized = sanitizeLogText(rawLog);
    expect(sanitized).not.toContain('cookieSecretVal');
    expect(sanitized).not.toContain('bearerSecret1234');
    expect(sanitized).not.toContain('spoofedWindowTitle');
    expect(sanitized).not.toContain('evil.example');
    expect(sanitized).not.toMatch(/\u001b/);
    expect(sanitized).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(sanitized).toContain('Cookie: ***');
    expect(sanitized).toContain('Authorization: ***');
    expect(sanitized).toContain('SAFE_VISIBLE_LINE');
  });

  it('redacts p%40ss%3A123 encoded proxy passwords, IPv6 userinfo URLs, and multiline JSON with ANSI escapes', () => {
    const colonProxy = 'http://alice:p%40ss%3A123@proxy.internal:8080';
    const colonRaw = `Connect via ${colonProxy}/path (decoded p@ss:123 and encoded p%40ss%3A123)`;
    const colonRedacted = redactSensitiveText(colonRaw, colonProxy);
    expect(colonRedacted).not.toContain('p@ss:123');
    expect(colonRedacted).not.toContain('p%40ss%3A123');
    expect(redactSensitiveText('http://alice:p%40ss%3A123@proxy.internal:8080/path')).toBe(
      'http://alice:***@proxy.internal:8080/path'
    );

    expect(maskProxyUrl('https://user:pass@[::1]:8080/path')).toBe(
      'https://user:***@[::1]:8080/path'
    );
    expect(maskProxyUrl('https://token@[::1]:8080/path')).toBe(
      'https://***@[::1]:8080/path'
    );
    expect(redactSensitiveText('Failed https://user:pass@[::1]:8080/path')).toBe(
      'Failed https://user:***@[::1]:8080/path'
    );
    expect(redactSensitiveText('Failed https://token@[::1]:8080/path')).toBe(
      'Failed https://***@[::1]:8080/path'
    );
    expect(redactSensitiveText('Failed https://:pass@[::1]:8080/path')).toBe(
      'Failed https://:***@[::1]:8080/path'
    );

    const multilineJsonAnsi =
      '{\n' +
      '  "cookie": "\u001b[31m_ui_key=secretJsonLine1\nsecretJsonLine2\u001b[0m",\n' +
      '  "authorization": "Bearer \u001b]0;spoof\u0007secretJsonBearer"\n' +
      '}';
    const sanitizedJson = sanitizeLogText(multilineJsonAnsi);
    expect(sanitizedJson).not.toContain('secretJsonLine1');
    expect(sanitizedJson).not.toContain('secretJsonLine2');
    expect(sanitizedJson).not.toContain('secretJsonBearer');
    expect(sanitizedJson).not.toContain('spoof');
    expect(sanitizedJson).not.toMatch(/\u001b|[\r\n]/);
    expect(sanitizedJson).toContain('"cookie":"***"');
    expect(sanitizedJson).toContain('"authorization":"***"');

    const escapedJson = redactSensitiveText('{"client_secret":"abc\\"def","_ui_key":"x\\"y"}');
    expect(escapedJson).toBe('{"client_secret":"***","_ui_key":"***"}');
  });

  it('validateAlertWebhookUrl and SessionAlertNotifier enforce ${origin}/*** masking and block ::/96 & NAT64 64:ff9b::/96 while allowing ::1', async () => {
    const notifierWithPath = new SessionAlertNotifier({
      webhookUrl: 'https://hooks.example.com/services/T123/B456/SECRET_TOKEN?api_key=leak#frag',
      fetcher: vi.fn(async () => {
        throw new Error('POST https://hooks.example.com/services/T123/B456/SECRET_TOKEN?api_key=leak failed');
      }) as unknown as typeof fetch,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    expect(notifierWithPath.isEnabled()).toBe(true);
    expect(notifierWithPath.getMaskedWebhookUrl()).toBe('https://hooks.example.com/***');

    const rootNotifier = new SessionAlertNotifier({
      webhookUrl: 'https://hooks.example.com/',
    });
    expect(rootNotifier.getMaskedWebhookUrl()).toBe('https://hooks.example.com');

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const delivered = await notifierWithPath.notify('session_revoked', 'allegrolokalnie.pl', {
        message: 'Failure at https://hooks.example.com/services/T123/B456/SECRET_TOKEN?api_key=leak',
      });
      expect(delivered).toBe(false);
      const stderrOutput = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(stderrOutput).toContain('https://hooks.example.com/***');
      expect(stderrOutput).not.toContain('SECRET_TOKEN');
      expect(stderrOutput).not.toContain('api_key=leak');
    } finally {
      stderrSpy.mockRestore();
    }

    // Loopback ::1 allowed on HTTP and HTTPS
    expect(validateAlertWebhookUrl('http://[::1]:8080/hook').hostname).toBe('[::1]');
    expect(validateAlertWebhookUrl('https://[::1]/hook').hostname).toBe('[::1]');

    // IPv4-compatible ::/96 and NAT64 64:ff9b::/96 blocked (::0.0.0.1 == ::1 is allowed)
    const blockedIpv6Urls = [
      'https://[::169.254.169.254]/hook',
      'https://[::0.0.0.2]/hook',
      'https://[::a9fe:a9fe]/hook',
      'https://[64:ff9b::169.254.169.254]/hook',
      'https://[64:ff9b::10.0.0.1]/hook',
      'https://[64:ff9b::a9fe:a9fe]/hook',
    ];
    for (const badUrl of blockedIpv6Urls) {
      expect(() => validateAlertWebhookUrl(badUrl)).toThrow(LokalnieError);
    }
  });
});

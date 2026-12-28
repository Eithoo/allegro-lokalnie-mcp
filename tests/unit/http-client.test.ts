import crypto from 'node:crypto';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MAX_REQUESTS_PER_MINUTE,
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  DEFAULT_WAF_COOLDOWN_MS,
  DEFAULT_WAF_COOLDOWN_STEPS_MS,
  HOST_PACING_IDLE_TTL_MS,
  LokalnieHttpClient,
  MAX_HOST_PACING_ENTRIES,
  MAX_HTTP_TIMEOUT_MS,
  MIN_HTTP_TIMEOUT_MS,
  detectWafChallenge,
  isWafChallengeResponse,
  validateImageUrl,
  validateResolvedHostIps,
  type HttpRequester,
} from '../../src/http/client.js';
import { LokalnieCookieJar, parseCookieString } from '../../src/http/cookie-jar.js';
import { LokalnieApiError, LokalnieError, LokalnieWafError } from '../../src/http/errors.js';

function encodeDerLength(len: number): Buffer {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function derSeq(items: Buffer[]): Buffer {
  return derWrap(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derWrap(0x31, Buffer.concat(items));
}

function derInt(value: Buffer): Buffer {
  const normalized = value[0]! & 0x80 ? Buffer.concat([Buffer.from([0x00]), value]) : value;
  return derWrap(0x02, normalized);
}

function derOid(arcs: number[]): Buffer {
  const out: number[] = [40 * arcs[0]! + arcs[1]!];
  for (let i = 2; i < arcs.length; i++) {
    let v = arcs[i]!;
    const encoded: number[] = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      encoded.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...encoded);
  }
  return derWrap(0x06, Buffer.from(out));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derWrap(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function createSelfSignedLocalhostCert(): { key: string; cert: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sigAlg = derSeq([derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00])]);
  const commonName = derSeq([
    derSet([derSeq([derOid([2, 5, 4, 3]), derWrap(0x0c, Buffer.from('localhost', 'utf8'))])]),
  ]);
  const now = Date.now();
  const validity = derSeq([
    derUtcTime(new Date(now - 3_600_000)),
    derUtcTime(new Date(now + 365 * 24 * 3_600_000)),
  ]);
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const basicConstraints = derSeq([
    derOid([2, 5, 29, 19]),
    Buffer.from([0x01, 0x01, 0xff]),
    derWrap(0x04, derSeq([Buffer.from([0x01, 0x01, 0xff])])),
  ]);
  const san = derSeq([
    derOid([2, 5, 29, 17]),
    derWrap(
      0x04,
      derSeq([
        derWrap(0x82, Buffer.from('localhost', 'ascii')),
        derWrap(0x87, Buffer.from([127, 0, 0, 1])),
      ])
    ),
  ]);
  const tbs = derSeq([
    derWrap(0xa0, derInt(Buffer.from([2]))),
    derInt(Buffer.from([1])),
    sigAlg,
    commonName,
    validity,
    commonName,
    spki,
    derWrap(0xa3, derSeq([basicConstraints, san])),
  ]);
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSeq([tbs, sigAlg, derWrap(0x03, Buffer.concat([Buffer.from([0]), signature]))]);
  const certB64 = certDer.toString('base64').match(/.{1,64}/g)?.join('\n') ?? '';
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certB64}\n-----END CERTIFICATE-----\n`,
  };
}

describe('Milestone 2 — CookieJar & LokalnieHttpClient', () => {
  const createdClients: LokalnieHttpClient[] = [];

  const createClient = (config: ConstructorParameters<typeof LokalnieHttpClient>[0] = {}) => {
    const client = new LokalnieHttpClient({
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
      ...config,
    });
    createdClients.push(client);
    return client;
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.LOKALNIE_HTTP_TIMEOUT_MS;
    delete process.env.LOKALNIE_MIN_REQUEST_INTERVAL_MS;
    delete process.env.LOKALNIE_MAX_REQUESTS_PER_MINUTE;
    delete process.env.LOKALNIE_WAF_COOLDOWN_MS;
    while (createdClients.length > 0) {
      createdClients.pop()?.destroy();
    }
  });

  describe('parseCookieString & LokalnieCookieJar', () => {
    it('parses raw _ui_key, Cookie headers, Unix cURL, and Windows cURL commands', () => {
      expect(parseCookieString('SFMyNTY.token.sig')).toEqual({
        cookies: { _ui_key: 'SFMyNTY.token.sig' },
      });

      expect(parseCookieString('Cookie: _ui_key=abc; _cmuid=123; wdctx=v5')).toEqual({
        cookies: { _ui_key: 'abc', _cmuid: '123', wdctx: 'v5' },
      });

      const unixCurl = `curl 'https://allegrolokalnie.pl/konto/oferty/obserwowane' \\
  -H 'user-agent: Mozilla/5.0 CustomBrowser/131' \\
  -H 'cookie: _ui_key=tok1; wdctx=v5_xyz'`;
      expect(parseCookieString(unixCurl)).toEqual({
        cookies: { _ui_key: 'tok1', wdctx: 'v5_xyz' },
        userAgent: 'Mozilla/5.0 CustomBrowser/131',
      });

      const winCurl = `curl ^"https://allegrolokalnie.pl/^" ^
  -H ^"Cookie: _ui_key=wintok; _cmuid=c1^"`;
      expect(parseCookieString(winCurl)).toEqual({
        cookies: { _ui_key: 'wintok', _cmuid: 'c1' },
      });

      const winPercentCurl = `curl ^"https://allegrolokalnie.pl/^" ^\r\n  -H ^"Cookie: _ui_key=tok^%3D1^%2B2; _cmuid=c1^" ^\r\n  -H ^"User-Agent: Win^%20Agent^"`;
      expect(parseCookieString(winPercentCurl)).toEqual({
        cookies: { _ui_key: 'tok%3D1%2B2', _cmuid: 'c1' },
        userAgent: 'Win%20Agent',
      });

      const ansiCCurl = `curl 'https://allegrolokalnie.pl/' \\
  -H $'user-agent: Mozilla/5.0 (Bob\\'s\\x20UA^1\\u0021)' \\
  -H $'cookie: _ui_key=a\\'b\\\\c^%20^\\'d; wdctx=v5\\x3d1'`;
      expect(parseCookieString(ansiCCurl)).toEqual({
        cookies: { _ui_key: "a'b\\c^%20^'d", wdctx: 'v5=1' },
        userAgent: "Mozilla/5.0 (Bob's UA^1!)",
      });

      const ansiCCookieFlagCurl = `curl 'https://allegrolokalnie.pl/' -b $'_ui_key=flag\\'1\\\\2^%3; _cmuid=c2'`;
      expect(parseCookieString(ansiCCookieFlagCurl)).toEqual({
        cookies: { _ui_key: "flag'1\\2^%3", _cmuid: 'c2' },
      });

      const mixedCompressedCurl = [
        'curl ^"https://allegrolokalnie.pl/^" ^',
        '  --compressed ^',
        '  -H ^"user-agent: Win^%20Agent^" ^',
        "  -H $'cookie: _ui_key=a\\\\\\'b^%20c; wdctx=1'",
      ].join('\r\n');
      expect(parseCookieString(mixedCompressedCurl)).toEqual({
        cookies: { _ui_key: "a\\'b^%20c", wdctx: '1' },
        userAgent: 'Win%20Agent',
      });

      expect(() => parseCookieString('curl https://allegrolokalnie.pl/')).toThrow(LokalnieError);
    });

    it('ingests Set-Cookie, honors Max-Age=0 / expired dates, and exposes names only', async () => {
      const jar = new LokalnieCookieJar();
      await jar.ingestSetCookieHeaders('allegrolokalnie.pl', [
        '_ui_key=anon123; Path=/; HttpOnly',
        '_cmuid=uuid-1; Max-Age=3600',
        'wdctx=v5abc; Path=/',
      ]);

      expect(jar.getCookieNames('allegrolokalnie.pl')).toEqual(['_ui_key', '_cmuid', 'wdctx']);
      expect(await jar.getCookieHeader('allegrolokalnie.pl')).toBe(
        '_ui_key=anon123; _cmuid=uuid-1; wdctx=v5abc'
      );

      await jar.ingestSetCookieHeaders('allegrolokalnie.pl', [
        '_cmuid=; Max-Age=0',
        'wdctx=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
      ]);
      expect(jar.getCookieNames('allegrolokalnie.pl')).toEqual(['_ui_key']);
    });
  });

  describe('Pooling, Proxy Redaction, WAF Circuit Breaker & Retries', () => {
    it('configures maxSockets=2 agents without proxy and omits agents when proxy is set', () => {
      const direct = createClient();
      expect(direct.maxSockets).toBe(2);
      expect(direct.maxFreeSockets).toBe(2);
      expect(direct.keepAlive).toBe(true);
      expect(direct.httpAgent).toBeDefined();
      expect(direct.httpsAgent).toBeDefined();

      const proxied = createClient({ proxyUrl: 'http://user:s3cr3t@proxy.local:8080' });
      expect(proxied.httpAgent).toBeUndefined();
      expect(proxied.httpsAgent).toBeUndefined();
      expect(proxied.getMaskedProxyUrl()).toBe('http://user:***@proxy.local:8080/');
    });

    it('detects WAF challenges BEFORE ingesting Set-Cookie and trips 5-minute circuit breaker', async () => {
      const mockRequester = vi.fn<HttpRequester>().mockResolvedValueOnce({
        statusCode: 200,
        headers: {
          'set-cookie': ['_ui_key=poisoned_waf_cookie; Path=/', 'datadome=bad; Path=/'],
        },
        body: '<html><iframe src="https://geo.captcha-delivery.com/allegrocaptcha"></iframe></html>',
      });

      const client = createClient({ requester: mockRequester, wafCooldownMs: 300_000 });
      await client.getCookieJar().setCookies('allegrolokalnie.pl', { _ui_key: 'clean_cookie' });

      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty', method: 'GET' })
      ).rejects.toThrow(LokalnieWafError);

      // Clean cookie MUST NOT be poisoned by Set-Cookie from the WAF challenge response!
      expect(await client.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'clean_cookie'
      );
      expect(await client.getCookieJar().getCookie('allegrolokalnie.pl', 'datadome')).toBeUndefined();

      // Subsequent request fast-fails without hitting mockRequester during cooldown
      const wafStatus = client.getWafStatus('allegrolokalnie.pl');
      expect(wafStatus.blocked).toBe(true);
      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty', method: 'GET' })
      ).rejects.toThrow(/cooldown active/i);
      expect(mockRequester).toHaveBeenCalledTimes(1);

      expect(isWafChallengeResponse(403, '<html><title>Access Denied</title></html>')).toBeDefined();
      expect(isWafChallengeResponse(429, 'allegrocaptcha')).toBeDefined();
      expect(isWafChallengeResponse(200, '<html><body>Normal listing</body></html>')).toBeUndefined();
    });

    it('retries transient GET errors only and NEVER retries POST/PUT/DELETE', async () => {
      const mockRequester = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 503,
          headers: { 'retry-after': '0' },
          body: 'Temporarily unavailable',
        })
        .mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: '{"ok":true}',
        });

      const client = createClient({ requester: mockRequester, maxRetries: 2 });
      const res = await client.requestJson<{ ok: boolean }>({
        url: 'https://allegrolokalnie.pl/api/similar_offers',
        method: 'GET',
      });
      expect(res.ok).toBe(true);
      expect(mockRequester).toHaveBeenCalledTimes(3);

      // PUT must fail fast with 0 retries
      mockRequester.mockReset();
      mockRequester.mockResolvedValueOnce({
        statusCode: 502,
        headers: {},
        body: 'Bad Gateway',
      });
      await expect(
        client.requestJson({
          url: 'https://allegrolokalnie.pl/api/offers/biddings/1',
          method: 'PUT',
          json: { price_cents: 1000 },
        })
      ).rejects.toThrow(LokalnieApiError);
      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('enforces SSRF image validation, 5 MiB byte cap, and <= 3 manual redirects', async () => {
      expect(() => validateImageUrl('http://a.allegroimg.com/img.jpg')).toThrow(LokalnieError);
      expect(() => validateImageUrl('https://127.0.0.1/img.jpg')).toThrow(LokalnieError);
      expect(() => validateImageUrl('https://169.254.169.254/latest')).toThrow(LokalnieError);
      expect(() => validateImageUrl('https://user:pass@a.allegroimg.com/img.jpg')).toThrow(
        LokalnieError
      );
      expect(() => validateImageUrl('https://a.allegroimg.com:8443/img.jpg')).toThrow(LokalnieError);
      await expect(
        validateResolvedHostIps('https://rebind.example/img.jpg', async () => [
          { address: '10.0.0.5', family: 4 },
        ])
      ).rejects.toThrow(LokalnieError);

      // Oversized Content-Length rejected cleanly
      const oversizedReq = vi.fn<HttpRequester>().mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-length': String(6 * 1024 * 1024), 'content-type': 'image/jpeg' },
        body: '',
      });
      const imgClient = createClient({ requester: oversizedReq });
      await expect(
        imgClient.fetchImageAsBase64('https://a.allegroimg.com/original/pic.jpg')
      ).rejects.toThrow(/exceeds maximum allowed limit/i);

      // Redirect loop > 3 hops rejected cleanly
      const loopReq = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 302,
        headers: { location: 'https://a.allegroimg.com/next.jpg' },
        body: '',
      });
      const loopClient = createClient({ requester: loopReq });
      await expect(
        loopClient.fetchImageAsBase64('https://a.allegroimg.com/start.jpg')
      ).rejects.toThrow(/maximum redirect limit/i);
      expect(loopReq).toHaveBeenCalledTimes(4); // hop 0..3
    });
  });

  describe('M2 Audit Regression Guards', () => {
    it('forces 0 retries on non-GET requests even when maxRetries is explicitly passed', async () => {
      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 503,
        headers: {},
        body: 'upstream unavailable',
      });
      const client = createClient({ requester: req });

      await expect(
        client.requestJson({
          url: 'https://allegrolokalnie.pl/api/offers/biddings/123',
          method: 'PUT',
          json: { price_cents: 10_000 },
          maxRetries: 2,
        })
      ).rejects.toThrow(LokalnieApiError);

      expect(req).toHaveBeenCalledTimes(1);
    });

    it('parses RFC/ISO Retry-After dates instead of reading date prefix digits as seconds', () => {
      const client = createClient({ baseRetryDelayMs: 50 });
      const futureIso = new Date(Date.now() + 4500).toUTCString();
      const delayMs = client.calculateBackoffDelay(1, futureIso);

      expect(delayMs).toBeGreaterThanOrEqual(2500);
      expect(delayMs).toBeLessThanOrEqual(5000);
    });

    it('normalizes whitespace proxyUrl to undefined so agents are not suppressed', () => {
      const client = createClient({ proxyUrl: '   ' });
      expect(client.getProxyUrl()).toBeUndefined();
      expect(client.getMaskedProxyUrl()).toBeUndefined();
    });

    it('clears stale Cookie header across manual redirects when Max-Age=0 empties the jar', async () => {
      const seenHeaders: Array<Record<string, string> | undefined> = [];
      let callIndex = 0;
      const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        seenHeaders.push(opts.headers as Record<string, string> | undefined);
        callIndex += 1;
        if (callIndex === 1) {
          return {
            statusCode: 302,
            headers: {
              location: 'https://allegrolokalnie.pl/after-logout',
              'set-cookie': '_ui_key=deleted; Max-Age=0; Path=/',
            },
            body: '',
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html>ok</html>',
        };
      });

      const client = createClient({ requester: req });
      await client.getCookieJar().setCookies('allegrolokalnie.pl', { _ui_key: 'active-token' });

      const res = await client.requestText({
        url: 'https://allegrolokalnie.pl/start-logout',
        followRedirect: false,
        manualRedirects: true,
      });

      expect(res.statusCode).toBe(200);
      expect(seenHeaders[0]?.Cookie).toContain('_ui_key=active-token');
      expect(seenHeaders[1]?.Cookie).toBeUndefined();
      expect(seenHeaders[1]?.cookie).toBeUndefined();
    });
  });

  describe('WAF Diagnostics, Per-Host Pacing & Adaptive Circuit Breaker', () => {
    it('identifies all WAF challenge markers via detectWafChallenge and keeps isWafChallengeResponse compatible', () => {
      expect(detectWafChallenge(429, '<html>allegrocaptcha</html>')).toEqual({
        reason: 'WAF/CAPTCHA marker detected on HTTP 429',
        marker: 'allegrocaptcha',
      });
      expect(detectWafChallenge(403, '<iframe src="https://geo.captcha-delivery.com">')).toEqual({
        reason: 'WAF/CAPTCHA marker detected on HTTP 403',
        marker: 'captcha-delivery',
      });
      expect(detectWafChallenge(429, '<script>var x="DataDome";</script>')).toEqual({
        reason: 'WAF/CAPTCHA marker detected on HTTP 429',
        marker: 'datadome',
      });
      expect(detectWafChallenge(200, 'dd=abc&host=geo.captcha.example')).toEqual({
        reason: 'WAF/CAPTCHA marker detected on HTTP 200',
        marker: 'geo-captcha',
      });
      expect(detectWafChallenge(403, '<html><title>Access Denied</title></html>')).toEqual({
        reason: 'HTML challenge on HTTP 403',
        marker: 'html_403_challenge',
      });
      expect(detectWafChallenge(200, '<html><body>Clean listing page</body></html>')).toBeUndefined();
      expect(isWafChallengeResponse(429, 'datadome')).toBe('WAF/CAPTCHA marker detected on HTTP 429');
    });

    it('unifies HTML-on-JSON WAF trips through tripWafBreaker without poisoning cookies', async () => {
      const req = vi.fn<HttpRequester>().mockResolvedValueOnce({
        statusCode: 200,
        headers: {
          'retry-after': '45',
          'set-cookie': '_ui_key=poisoned_json_waf; Path=/',
        },
        body: '<!DOCTYPE html><html><body>Challenge</body></html>',
      });
      const client = createClient({ requester: req });
      await client.getCookieJar().setCookies('allegrolokalnie.pl', { _ui_key: 'SFMyNTY.clean.tok' });

      let caught: unknown;
      try {
        await client.requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers' });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(LokalnieWafError);
      const wafErr = caught as LokalnieWafError;
      expect(wafErr.toJSON()).toMatchObject({
        code: 'LOKALNIE_WAF_BLOCKED',
        statusCode: 200,
        retryAfterMs: 45_000,
        source: 'upstream',
        marker: 'html_on_json_endpoint',
        retryAfterSource: 'header',
        upstreamRetryAfter: '45',
        usedSessionCookies: true,
        strikeCount: 1,
      });
      expect(JSON.stringify(wafErr.toJSON())).not.toContain('SFMyNTY.clean.tok');
      expect(await client.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'SFMyNTY.clean.tok'
      );
    });

    it('re-checks WAF inside the per-host pacing queue so queued parallel calls fast-fail without hitting upstream', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      let resolveFirst!: (res: {
        statusCode: number;
        headers: Record<string, string>;
        body: string;
      }) => void;
      const req = vi.fn<HttpRequester>().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      );

      const client = new LokalnieHttpClient({
        requester: req,
        baseRetryDelayMs: 0,
        minRequestIntervalMs: 900,
      });
      createdClients.push(client);

      const p1 = client
        .requestText({ url: 'https://allegrolokalnie.pl/oferty/q/a' })
        .catch((err) => err as unknown);
      const p2 = client
        .requestText({ url: 'https://allegrolokalnie.pl/oferty/q/b' })
        .catch((err) => err as unknown);
      const p3 = client
        .requestText({ url: 'https://allegrolokalnie.pl/oferty/q/c' })
        .catch((err) => err as unknown);

      // Flush microtasks so all 3 calls enter runWithPacing on allegrolokalnie.pl
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getRateLimitStatus('allegrolokalnie.pl').queuedRequests).toBe(3);
      expect(req).toHaveBeenCalledTimes(1);

      resolveFirst({
        statusCode: 429,
        headers: {},
        body: '<html><iframe src="https://geo.captcha-delivery.com/allegrocaptcha"></iframe></html>',
      });

      const [e1, e2, e3] = await Promise.all([p1, p2, p3]);
      expect(req).toHaveBeenCalledTimes(1);

      expect(e1).toBeInstanceOf(LokalnieWafError);
      expect((e1 as LokalnieWafError).toJSON()).toMatchObject({
        source: 'upstream',
        marker: 'allegrocaptcha',
        retryAfterSource: 'fallback',
        retryAfterMs: 30_000,
        usedSessionCookies: false,
        strikeCount: 1,
      });

      for (const queuedErr of [e2, e3]) {
        expect(queuedErr).toBeInstanceOf(LokalnieWafError);
        expect((queuedErr as LokalnieWafError).toJSON()).toMatchObject({
          source: 'circuit_breaker',
          marker: 'allegrocaptcha',
          retryAfterSource: 'fallback',
          strikeCount: 1,
        });
        expect((queuedErr as LokalnieWafError).retryAfterMs).toBe(30_000);
      }

      // Queued fast-fails must NOT record extra window timestamps or leak queuedRequests
      expect(client.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        recentRequestsInWindow: 1,
        queuedRequests: 0,
      });
    });

    it('prevents queued parallel races even when minRequestIntervalMs=0 and maxRequestsPerMinute>0', async () => {
      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 429,
        headers: {},
        body: 'datadome challenge',
      });
      const client = createClient({
        requester: req,
        minRequestIntervalMs: 0,
        maxRequestsPerMinute: 20,
      });

      const results = await Promise.all([
        client
          .requestText({ url: 'https://allegrolokalnie.pl/oferty/q/1' })
          .catch((err) => err as LokalnieWafError),
        client
          .requestText({ url: 'https://allegrolokalnie.pl/oferty/q/2' })
          .catch((err) => err as LokalnieWafError),
      ]);

      expect(req).toHaveBeenCalledTimes(1);
      expect(results[0]).toBeInstanceOf(LokalnieWafError);
      expect(results[1]).toBeInstanceOf(LokalnieWafError);
      expect((results[0] as LokalnieWafError).source).toBe('upstream');
      expect((results[1] as LokalnieWafError).source).toBe('circuit_breaker');
      expect(client.getRateLimitStatus('allegrolokalnie.pl').recentRequestsInWindow).toBe(1);
    });

    it('isolates per-host pacing queues between allegrolokalnie.pl SSR and a.allegroimg.com CDN', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      let resolveSsr!: (res: {
        statusCode: number;
        headers: Record<string, string>;
        body: string;
      }) => void;
      const callOrder: string[] = [];

      const req = vi.fn<HttpRequester>().mockImplementation((opts) => {
        const url = String(opts.url);
        callOrder.push(url);
        if (url.includes('allegrolokalnie.pl')) {
          return new Promise((resolve) => {
            resolveSsr = resolve;
          });
        }
        return Promise.resolve({
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: '',
          rawBody: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        });
      });

      const client = new LokalnieHttpClient({
        requester: req,
        baseRetryDelayMs: 0,
        minRequestIntervalMs: 900,
      });
      createdClients.push(client);

      const ssrPromise1 = client.requestText({ url: 'https://allegrolokalnie.pl/oferty/1' });
      const ssrPromise2 = client.requestText({ url: 'https://allegrolokalnie.pl/oferty/2' });
      await vi.advanceTimersByTimeAsync(0);

      // SSR #1 is in-flight, SSR #2 is queued behind it on allegrolokalnie.pl
      expect(callOrder).toEqual(['https://allegrolokalnie.pl/oferty/1']);
      expect(client.getRateLimitStatus('allegrolokalnie.pl').queuedRequests).toBe(2);

      // CDN image on a.allegroimg.com starts and completes immediately without contending with SSR queue
      const imgResult = await client.fetchImageAsBase64('https://a.allegroimg.com/original/a.jpg');
      expect(imgResult.byteLength).toBe(4);
      expect(callOrder).toEqual([
        'https://allegrolokalnie.pl/oferty/1',
        'https://a.allegroimg.com/original/a.jpg',
      ]);
      expect(client.getRateLimitStatus('allegrolokalnie.pl').recentRequestsInWindow).toBe(1);

      resolveSsr({ statusCode: 200, headers: {}, body: '<html>ok</html>' });
      await ssrPromise1;
      await vi.advanceTimersByTimeAsync(1_250);
      resolveSsr({ statusCode: 200, headers: {}, body: '<html>ok2</html>' });
      await ssrPromise2;
      expect(callOrder).toEqual([
        'https://allegrolokalnie.pl/oferty/1',
        'https://a.allegroimg.com/original/a.jpg',
        'https://allegrolokalnie.pl/oferty/2',
      ]);
      expect(client.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        recentRequestsInWindow: 2,
        queuedRequests: 0,
      });
    });

    it('enforces default minRequestIntervalMs (900ms + 0..300ms jitter) and rolling 60s window governor', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));
      vi.spyOn(Math, 'random').mockReturnValue(0.5); // floor(0.5 * 301) = 150ms jitter

      const execTimes: number[] = [];
      const req = vi.fn<HttpRequester>().mockImplementation(async () => {
        execTimes.push(Date.now());
        return { statusCode: 200, headers: {}, body: 'ok' };
      });

      const pacedClient = new LokalnieHttpClient({ requester: req, baseRetryDelayMs: 0 });
      createdClients.push(pacedClient);

      expect(pacedClient.getRateLimitStatus('allegrolokalnie.pl')).toEqual({
        domain: 'allegrolokalnie.pl',
        minRequestIntervalMs: DEFAULT_MIN_REQUEST_INTERVAL_MS,
        maxRequestsPerMinute: DEFAULT_MAX_REQUESTS_PER_MINUTE,
        recentRequestsInWindow: 0,
        queuedRequests: 0,
      });

      const p1 = pacedClient.requestText({ url: 'https://allegrolokalnie.pl/oferty/1' });
      const p2 = pacedClient.requestText({ url: 'https://allegrolokalnie.pl/oferty/2' });

      await vi.advanceTimersByTimeAsync(1_049);
      expect(execTimes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([p1, p2]);
      expect(execTimes).toHaveLength(2);
      expect(execTimes[1]! - execTimes[0]!).toBe(1_050);

      // Rolling 60s window governor with minRequestIntervalMs: 0, maxRequestsPerMinute: 3
      const winTimes: number[] = [];
      const winReq = vi.fn<HttpRequester>().mockImplementation(async () => {
        winTimes.push(Date.now());
        return { statusCode: 200, headers: {}, body: 'ok' };
      });
      const winClient = createClient({
        requester: winReq,
        minRequestIntervalMs: 0,
        maxRequestsPerMinute: 3,
      });

      const start = Date.now();
      const w1 = winClient.requestText({ url: 'https://allegrolokalnie.pl/oferty/w1' });
      const w2 = winClient.requestText({ url: 'https://allegrolokalnie.pl/oferty/w2' });
      const w3 = winClient.requestText({ url: 'https://allegrolokalnie.pl/oferty/w3' });
      const w4 = winClient.requestText({ url: 'https://allegrolokalnie.pl/oferty/w4' });

      await vi.advanceTimersByTimeAsync(0);
      expect(winTimes).toHaveLength(3);
      expect(winClient.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        recentRequestsInWindow: 3,
        queuedRequests: 1,
      });

      await vi.advanceTimersByTimeAsync(59_999);
      expect(winTimes).toHaveLength(3);

      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([w1, w2, w3, w4]);
      expect(winTimes).toHaveLength(4);
      expect(winTimes[3]! - start).toBe(60_000);
      expect(winClient.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        recentRequestsInWindow: 1,
        queuedRequests: 0,
      });
    });

    it('auto-disables maxRequestsPerMinute when minRequestIntervalMs=0 unless explicitly configured, and parses env vars cleanly', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const zeroClient = createClient({ minRequestIntervalMs: 0 });
      expect(zeroClient.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        minRequestIntervalMs: 0,
        maxRequestsPerMinute: 0,
      });

      const wafReq = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 429,
        headers: {},
        body: 'allegrocaptcha',
      });

      process.env.LOKALNIE_MIN_REQUEST_INTERVAL_MS = '1200';
      process.env.LOKALNIE_MAX_REQUESTS_PER_MINUTE = '15';
      process.env.LOKALNIE_WAF_COOLDOWN_MS = '90000';
      const envClient = new LokalnieHttpClient({ requester: wafReq, baseRetryDelayMs: 0 });
      createdClients.push(envClient);
      expect(envClient.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        minRequestIntervalMs: 1200,
        maxRequestsPerMinute: 15,
      });
      // Verify LOKALNIE_WAF_COOLDOWN_MS=90000 caps strike 2 cooldown at 90_000ms (instead of 120_000ms)
      await expect(
        envClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({ retryAfterMs: 30_000, strikeCount: 1 });
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(
        envClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({ retryAfterMs: 90_000, strikeCount: 2 });

      process.env.LOKALNIE_MIN_REQUEST_INTERVAL_MS = '0';
      delete process.env.LOKALNIE_MAX_REQUESTS_PER_MINUTE;
      const envZeroClient = new LokalnieHttpClient({ baseRetryDelayMs: 0 });
      createdClients.push(envZeroClient);
      expect(envZeroClient.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        minRequestIntervalMs: 0,
        maxRequestsPerMinute: 0,
      });

      process.env.LOKALNIE_MIN_REQUEST_INTERVAL_MS = 'not-a-number';
      process.env.LOKALNIE_MAX_REQUESTS_PER_MINUTE = '-5';
      process.env.LOKALNIE_WAF_COOLDOWN_MS = '0';
      const fallbackClient = new LokalnieHttpClient({ requester: wafReq, baseRetryDelayMs: 0 });
      createdClients.push(fallbackClient);
      expect(fallbackClient.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        minRequestIntervalMs: DEFAULT_MIN_REQUEST_INTERVAL_MS,
        maxRequestsPerMinute: DEFAULT_MAX_REQUESTS_PER_MINUTE,
      });
      // Verify invalid LOKALNIE_WAF_COOLDOWN_MS='0' falls back to DEFAULT_WAF_COOLDOWN_MS (300_000ms)
      await expect(
        fallbackClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({ retryAfterMs: 30_000, strikeCount: 1 });
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(
        fallbackClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({ retryAfterMs: 120_000, strikeCount: 2 });
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(
        fallbackClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({ retryAfterMs: 300_000, strikeCount: 3 });

      expect(DEFAULT_WAF_COOLDOWN_MS).toBe(300_000);
      expect(DEFAULT_WAF_COOLDOWN_STEPS_MS).toEqual([30_000, 120_000, 300_000]);
    });

    it('escalates adaptive WAF cooldown 30s -> 120s -> 300s, respects Retry-After precedence, and resets on clean recovery', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 429,
        headers: {},
        body: 'allegrocaptcha',
      });
      const client = createClient({ requester: req });

      // Strike 1 -> 30s
      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({
        retryAfterMs: 30_000,
        retryAfterSource: 'fallback',
        strikeCount: 1,
        marker: 'allegrocaptcha',
      });
      expect(client.getWafStatus('allegrolokalnie.pl')).toMatchObject({
        blocked: true,
        strikeCount: 1,
        lastStatusCode: 429,
        lastMarker: 'allegrocaptcha',
        lastRetryAfterSource: 'fallback',
      });

      // After 30s cooldown expires, Strike 2 -> 120s
      await vi.advanceTimersByTimeAsync(30_000);
      expect(client.getWafStatus('allegrolokalnie.pl')).toMatchObject({
        blocked: false,
        strikeCount: 1,
      });

      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({
        retryAfterMs: 120_000,
        retryAfterSource: 'fallback',
        strikeCount: 2,
      });

      // After 120s cooldown expires, Strike 3 -> 300s
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({
        retryAfterMs: 300_000,
        retryAfterSource: 'fallback',
        strikeCount: 3,
      });

      // Clean bypassWafCheck probe while blocked recovers client and resets strikes to 0
      req.mockResolvedValueOnce({
        statusCode: 200,
        headers: {},
        body: '<html>recovered</html>',
      });
      const probeRes = await client.requestText({
        url: 'https://allegrolokalnie.pl/oferty',
        bypassWafCheck: true,
      });
      expect(probeRes.statusCode).toBe(200);
      expect(client.getWafStatus('allegrolokalnie.pl')).toEqual({
        domain: 'allegrolokalnie.pl',
        blocked: false,
      });

      // Next WAF after recovery starts at Strike 1 (30s) again
      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({
        retryAfterMs: 30_000,
        strikeCount: 1,
      });

      // clearWafCooldown resets strikes & metadata cleanly
      client.clearWafCooldown('allegrolokalnie.pl');
      expect(client.getWafStatus('allegrolokalnie.pl')).toEqual({
        domain: 'allegrolokalnie.pl',
        blocked: false,
      });
    });

    it('honors Retry-After headers on WAF (clamped 5s..600s, strike 1 header vs strike >=2 max with ladder)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const req = vi.fn<HttpRequester>();
      const client = createClient({ requester: req });

      // Strike 1: small header (2s) clamped up to 5s and preferred over 30s fallback
      req.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '2' },
        body: 'datadome',
      });
      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({
        retryAfterMs: 5_000,
        retryAfterSource: 'header',
        upstreamRetryAfter: '2',
        strikeCount: 1,
      });

      // Strike 2: header (15s) < ladder (120s) -> uses ladder 120s ('fallback')
      await vi.advanceTimersByTimeAsync(5_000);
      req.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '15' },
        body: 'datadome',
      });
      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({
        retryAfterMs: 120_000,
        retryAfterSource: 'fallback',
        upstreamRetryAfter: '15',
        strikeCount: 2,
      });

      // Strike 3: huge header (900s) clamped to 600s >= ladder (300s) -> uses header 600s ('header')
      await vi.advanceTimersByTimeAsync(120_000);
      req.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '900' },
        body: 'datadome',
      });
      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({
        retryAfterMs: 600_000,
        retryAfterSource: 'header',
        upstreamRetryAfter: '900',
        strikeCount: 3,
      });

      // HTTP-date header and Retry-After: 0 fallback
      client.clearWafCooldown('allegrolokalnie.pl');
      const httpDate = new Date(Date.now() + 75_000).toUTCString();
      req.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': httpDate },
        body: 'datadome',
      });
      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({
        retryAfterMs: 75_000,
        retryAfterSource: 'header',
        upstreamRetryAfter: httpDate,
        strikeCount: 1,
      });

      client.clearWafCooldown('allegrolokalnie.pl');
      req.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '0' },
        body: 'datadome',
      });
      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({
        retryAfterMs: 30_000,
        retryAfterSource: 'fallback',
        upstreamRetryAfter: '0',
        strikeCount: 1,
      });

      // wafCooldownMs cap and custom wafCooldownStepsMs
      const cappedClient = createClient({
        requester: req,
        wafCooldownMs: 45_000,
        wafCooldownStepsMs: [10_000, 60_000],
      });
      req.mockResolvedValueOnce({ statusCode: 429, headers: {}, body: 'datadome' });
      await expect(
        cappedClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({ retryAfterMs: 10_000, strikeCount: 1 });
      await vi.advanceTimersByTimeAsync(10_000);
      req.mockResolvedValueOnce({ statusCode: 429, headers: {}, body: 'datadome' });
      await expect(
        cappedClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toMatchObject({ retryAfterMs: 45_000, strikeCount: 2 });
    });

    it('advances host pacing floor on non-WAF HTTP 429 with Retry-After while preserving LokalnieApiError', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const callTimes: number[] = [];
      const req = vi
        .fn<HttpRequester>()
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return {
            statusCode: 429,
            headers: { 'retry-after': '6' },
            body: '{"error":"rate limit exceeded"}',
          };
        })
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return {
            statusCode: 200,
            headers: {},
            body: '{"ok":true}',
          };
        });

      const client = createClient({ requester: req, maxRetries: 0 });
      await expect(
        client.requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers' })
      ).rejects.toThrow(LokalnieApiError);

      // Next request must honor the 6s Retry-After floor set by the exhausted non-WAF 429
      const secondPromise = client.requestJson<{ ok: boolean }>({
        url: 'https://allegrolokalnie.pl/api/similar_offers',
      });

      await vi.advanceTimersByTimeAsync(5_999);
      expect(callTimes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      const secondRes = await secondPromise;
      expect(secondRes.ok).toBe(true);
      expect(callTimes).toHaveLength(2);
      expect(callTimes[1]! - callTimes[0]!).toBe(6_000);
    });

    it('re-checks nextAllowedAt in a loop under !needsSerialization when floor is extended mid-sleep', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      let resolveSlow429!: (res: {
        statusCode: number;
        headers: Record<string, string>;
        body: string;
      }) => void;
      const thirdCallTimes: number[] = [];

      const req = vi
        .fn<HttpRequester>()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSlow429 = resolve;
            })
        )
        .mockResolvedValueOnce({
          statusCode: 429,
          headers: { 'retry-after': '4' },
          body: '{"error":"rate limited"}',
        })
        .mockImplementationOnce(async () => {
          thirdCallTimes.push(Date.now());
          return { statusCode: 200, headers: {}, body: '{"ok":true}' };
        });

      const client = createClient({
        requester: req,
        maxRetries: 0,
        minRequestIntervalMs: 0,
      });

      const startMs = Date.now();
      // Launch req 1 (in-flight slow 429) and req 2 (immediate 429 Retry-After: 4s) concurrently
      const slowP = client
        .requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers' })
        .catch((err) => err as unknown);
      const fastP = client
        .requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers' })
        .catch((err) => err as unknown);

      expect(await fastP).toBeInstanceOf(LokalnieApiError);

      // Req 3 enters while nextAllowedAt = startMs + 4_000 and sleeps
      const thirdP = client.requestJson<{ ok: boolean }>({
        url: 'https://allegrolokalnie.pl/api/similar_offers',
      });

      // At T + 2_000, slow req 1 returns 429 Retry-After: 10s -> pushes nextAllowedAt to T + 12_000
      await vi.advanceTimersByTimeAsync(2_000);
      resolveSlow429({
        statusCode: 429,
        headers: { 'retry-after': '10' },
        body: '{"error":"rate limited longer"}',
      });
      expect(await slowP).toBeInstanceOf(LokalnieApiError);

      // At T + 4_000 (original floor), req 3 must re-check and keep waiting until T + 12_000
      await vi.advanceTimersByTimeAsync(9_999);
      expect(thirdCallTimes).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      const thirdRes = await thirdP;
      expect(thirdRes.ok).toBe(true);
      expect(thirdCallTimes).toHaveLength(1);
      expect(thirdCallTimes[0]! - startMs).toBe(12_000);
    });
  });

  describe('PR A1 Hardening (S1–S5 & Redirect Hardening)', () => {
    it('S2: enforces TLS verification by default against self-signed HTTPS servers and allows explicit opt-out', async () => {
      const { key, cert } = createSelfSignedLocalhostCert();
      const server = https.createServer({ key, cert }, (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"tls":"ok"}');
      });

      await new Promise<void>((resolve) => {
        server.listen(0, () => resolve());
      });

      try {
        const port = (server.address() as AddressInfo).port;
        const targetUrl = `https://localhost:${port}/health`;

        const strictClient = createClient({
          maxRetries: 0,
          minRequestIntervalMs: 0,
        });
        let tlsErr: unknown;
        try {
          await strictClient.requestJson({ url: targetUrl });
        } catch (err) {
          tlsErr = err;
        }
        expect(tlsErr).toBeDefined();
        const errChainText = [
          tlsErr instanceof Error ? tlsErr.message : String(tlsErr),
          (tlsErr as { code?: string })?.code ?? '',
          (tlsErr as { cause?: Error & { code?: string } })?.cause?.message ?? '',
          (tlsErr as { cause?: Error & { code?: string } })?.cause?.code ?? '',
        ].join(' ');
        expect(errChainText).toMatch(
          /self[- ]signed|certificate|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN/i
        );

        const permissiveClient = createClient({
          maxRetries: 0,
          minRequestIntervalMs: 0,
          rejectUnauthorized: false,
        });
        const ok = await permissiveClient.requestJson<{ tls: string }>({ url: targetUrl });
        expect(ok).toEqual({ tls: 'ok' });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('S3: sends realistic GET, JSON, mutation, and CDN headers with case-insensitive overrides', async () => {
      const seenHeaders: Array<Record<string, string> | undefined> = [];
      const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        seenHeaders.push(opts.headers as Record<string, string> | undefined);
        const isImg = String(opts.url).includes('allegroimg.com');
        return {
          statusCode: 200,
          headers: { 'content-type': isImg ? 'image/jpeg' : 'application/json' },
          body: isImg ? '' : '{"ok":true}',
          rawBody: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        };
      });

      const client = createClient({ requester: req });

      // 1. SSR GET omits default Accept and Origin, keeps Referer & Accept-Language
      await client.requestText({ url: 'https://allegrolokalnie.pl/oferty', method: 'GET' });
      expect(seenHeaders[0]?.Accept).toBeUndefined();
      expect(seenHeaders[0]?.accept).toBeUndefined();
      expect(seenHeaders[0]?.Origin).toBeUndefined();
      expect(seenHeaders[0]?.origin).toBeUndefined();
      expect(seenHeaders[0]?.Referer).toBe('https://allegrolokalnie.pl/');
      expect(seenHeaders[0]?.['Accept-Language']).toBe('pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7');

      // 2. JSON GET includes Accept: application/json..., omits Origin, keeps Referer
      await client.requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers', method: 'GET' });
      expect(seenHeaders[1]?.Accept).toBe('application/json, text/plain, */*');
      expect(seenHeaders[1]?.Origin).toBeUndefined();
      expect(seenHeaders[1]?.Referer).toBe('https://allegrolokalnie.pl/');

      // 3. PUT mutation includes Origin & Referer
      await client.requestJson({
        url: 'https://allegrolokalnie.pl/api/offers/biddings/1',
        method: 'PUT',
        json: { price_cents: 1000 },
      });
      expect(seenHeaders[2]?.Origin).toBe('https://allegrolokalnie.pl');
      expect(seenHeaders[2]?.Referer).toBe('https://allegrolokalnie.pl/');

      // 4. CDN image fetch omits Origin and Referer
      await client.fetchImageAsBase64('https://a.allegroimg.com/original/pic.jpg');
      expect(seenHeaders[3]?.Origin).toBeUndefined();
      expect(seenHeaders[3]?.Referer).toBeUndefined();
      expect(seenHeaders[3]?.Accept).toContain('image/jpeg');

      // 5. Case-insensitive caller overrides do not create duplicate cased keys
      await client.requestJson({
        url: 'https://allegrolokalnie.pl/api/test',
        method: 'POST',
        json: { a: 1 },
        headers: {
          accept: 'application/vnd.custom+json',
          origin: 'https://custom.origin.test',
          referer: 'https://custom.referer.test/',
          'accept-language': 'en-US',
          'content-type': 'application/merge-patch+json',
        },
      });
      expect(seenHeaders[4]?.accept).toBe('application/vnd.custom+json');
      expect(seenHeaders[4]?.Accept).toBeUndefined();
      expect(seenHeaders[4]?.origin).toBe('https://custom.origin.test');
      expect(seenHeaders[4]?.Origin).toBeUndefined();
      expect(seenHeaders[4]?.referer).toBe('https://custom.referer.test/');
      expect(seenHeaders[4]?.Referer).toBeUndefined();
      expect(seenHeaders[4]?.['accept-language']).toBe('en-US');
      expect(seenHeaders[4]?.['Accept-Language']).toBeUndefined();
      expect(seenHeaders[4]?.['content-type']).toBe('application/merge-patch+json');
      expect(seenHeaders[4]?.['Content-Type']).toBeUndefined();
    });

    it('S1: isolates CDN 403 WAF challenges via skipWafBreakerTrip without tripping allegrolokalnie.pl', async () => {
      const req = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 403,
          headers: { 'content-type': 'text/html' },
          body: '<html><title>Access Denied</title></html>',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><body>Clean SSR</body></html>',
        });

      const client = createClient({ requester: req });

      await expect(
        client.fetchImageAsBase64('https://a.allegroimg.com/original/blocked.jpg')
      ).rejects.toThrow(LokalnieWafError);

      expect(client.getWafStatus('allegrolokalnie.pl')).toEqual({
        domain: 'allegrolokalnie.pl',
        blocked: false,
      });

      const ssr = await client.requestText({ url: 'https://allegrolokalnie.pl/oferty' });
      expect(ssr.statusCode).toBe(200);
      expect(req).toHaveBeenCalledTimes(2);
    });

    it('S1: cancels active sleep timers cleanly on destroy() with LOKALNIE_HTTP_DESTROYED', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-28T00:00:00Z'));

      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 503,
        headers: { 'retry-after': '10' },
        body: 'busy',
      });
      const client = new LokalnieHttpClient({
        requester: req,
        maxRetries: 2,
        baseRetryDelayMs: 1_000,
        minRequestIntervalMs: 0,
      });
      createdClients.push(client);

      const pending = client
        .requestText({ url: 'https://allegrolokalnie.pl/oferty' })
        .catch((err) => err as unknown);

      await vi.advanceTimersByTimeAsync(0);
      client.destroy();

      const err = await pending;
      expect(err).toBeInstanceOf(LokalnieError);
      expect((err as LokalnieError).code).toBe('LOKALNIE_HTTP_DESTROYED');
      expect(req).toHaveBeenCalledTimes(1);
    });

    it('S1: clamps LOKALNIE_HTTP_TIMEOUT_MS to [1_000, 120_000] with warnings and respects explicit override', async () => {
      const seenTimeouts: number[] = [];
      const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        seenTimeouts.push((opts.timeout as { request: number }).request);
        return { statusCode: 200, headers: {}, body: 'ok' };
      });
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

      process.env.LOKALNIE_HTTP_TIMEOUT_MS = '250';
      const lowClient = createClient({ requester: req });
      await lowClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' });
      expect(seenTimeouts[0]).toBe(MIN_HTTP_TIMEOUT_MS);
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('clamping to 1000ms'));

      stderrSpy.mockClear();
      process.env.LOKALNIE_HTTP_TIMEOUT_MS = '999999';
      const highClient = createClient({ requester: req });
      await highClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' });
      expect(seenTimeouts[1]).toBe(MAX_HTTP_TIMEOUT_MS);
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('clamping to 120000ms'));

      stderrSpy.mockClear();
      process.env.LOKALNIE_HTTP_TIMEOUT_MS = 'not-a-number';
      const invalidClient = createClient({ requester: req });
      await invalidClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' });
      expect(seenTimeouts[2]).toBe(15_000);
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining('Ignoring invalid LOKALNIE_HTTP_TIMEOUT_MS')
      );

      process.env.LOKALNIE_HTTP_TIMEOUT_MS = '250';
      const overrideClient = createClient({ requester: req, timeoutMs: 42_000 });
      await overrideClient.requestText({ url: 'https://allegrolokalnie.pl/oferty' });
      expect(seenTimeouts[3]).toBe(42_000);
    });

    it('S4: aborts queued, sleeping, and retry requests cleanly via AbortSignal without leaking queuedRequests', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-28T00:00:00Z'));

      // 1. Pre-aborted signal never invokes requester
      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {},
        body: 'ok',
      });
      const client = createClient({ requester: req, minRequestIntervalMs: 900 });
      const preAborted = new AbortController();
      preAborted.abort(new Error('pre-aborted'));
      await expect(
        client.requestText({
          url: 'https://allegrolokalnie.pl/oferty',
          signal: preAborted.signal,
        })
      ).rejects.toThrow('pre-aborted');
      expect(req).toHaveBeenCalledTimes(0);
      expect(client.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        recentRequestsInWindow: 0,
        queuedRequests: 0,
      });

      // 2. Abort while sleeping in serialized pacing queue (!requester invoked, queuedRequests -> 0)
      await client.requestText({ url: 'https://allegrolokalnie.pl/oferty/1' });
      const queuedCtrl = new AbortController();
      const queuedPromise = client
        .requestText({
          url: 'https://allegrolokalnie.pl/oferty/2',
          signal: queuedCtrl.signal,
        })
        .catch((err) => err as unknown);

      await vi.advanceTimersByTimeAsync(0);
      expect(client.getRateLimitStatus('allegrolokalnie.pl').queuedRequests).toBe(1);

      queuedCtrl.abort(new Error('cancelled while sleeping'));
      const queuedErr = await queuedPromise;
      expect((queuedErr as Error).message).toBe('cancelled while sleeping');
      expect(req).toHaveBeenCalledTimes(1);
      expect(client.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        recentRequestsInWindow: 1,
        queuedRequests: 0,
      });

      // 3. Abort during non-serialized 429 floor sleep (!needsSerialization)
      const nonSerReq = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 429,
          headers: { 'retry-after': '5' },
          body: '{"error":"slow down"}',
        })
        .mockResolvedValueOnce({ statusCode: 200, headers: {}, body: 'ok' });
      const nonSerClient = createClient({
        requester: nonSerReq,
        maxRetries: 0,
        minRequestIntervalMs: 0,
      });
      await expect(
        nonSerClient.requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers' })
      ).rejects.toThrow(LokalnieApiError);

      const floorCtrl = new AbortController();
      const floorPromise = nonSerClient
        .requestJson({
          url: 'https://allegrolokalnie.pl/api/similar_offers',
          signal: floorCtrl.signal,
        })
        .catch((err) => err as unknown);
      await vi.advanceTimersByTimeAsync(0);
      expect(nonSerClient.getRateLimitStatus('allegrolokalnie.pl').queuedRequests).toBe(1);
      floorCtrl.abort(new Error('aborted floor wait'));
      expect(((await floorPromise) as Error).message).toBe('aborted floor wait');
      expect(nonSerReq).toHaveBeenCalledTimes(1);
      expect(nonSerClient.getRateLimitStatus('allegrolokalnie.pl').queuedRequests).toBe(0);

      // 4. Aborted request during transient TimeoutError does NOT retry
      const retryCtrl = new AbortController();
      const retryReq = vi.fn<HttpRequester>().mockImplementation(async () => {
        const timeoutErr = Object.assign(new Error('The operation timed out'), {
          name: 'TimeoutError',
        });
        retryCtrl.abort(new Error('caller aborted'));
        throw timeoutErr;
      });
      const retryClient = createClient({
        requester: retryReq,
        maxRetries: 2,
        minRequestIntervalMs: 0,
      });
      await expect(
        retryClient.requestText({
          url: 'https://allegrolokalnie.pl/oferty',
          signal: retryCtrl.signal,
        })
      ).rejects.toThrow('caller aborted');
      expect(retryReq).toHaveBeenCalledTimes(1);
    });

    it('S4: caps 429 pacing floor wait in both pacing paths, respects bypassWafCheck, and falls back on invalid timeoutMs', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-28T00:00:00Z'));

      for (const minRequestIntervalMs of [0, 900]) {
        const req = vi
          .fn<HttpRequester>()
          .mockResolvedValueOnce({
            statusCode: 429,
            headers: { 'retry-after': '45' },
            body: '{"error":"rate limit"}',
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: {},
            body: '{"ok":true}',
          });

        const client = createClient({
          requester: req,
          maxRetries: 0,
          minRequestIntervalMs,
          timeoutMs: 10_000,
        });

        await expect(
          client.requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers' })
        ).rejects.toThrow(LokalnieApiError);

        // 45_000ms wait > min(10_000, 30_000) -> fast-fails immediately with 429
        await expect(
          client.requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers' })
        ).rejects.toMatchObject({ statusCode: 429 });
        expect(req).toHaveBeenCalledTimes(1);
        expect(client.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
          recentRequestsInWindow: 1,
          queuedRequests: 0,
        });

        // Invalid timeoutMs (<= 0 / NaN) falls back to client.timeoutMs (10_000ms) -> still fast-fails
        await expect(
          client.requestJson({
            url: 'https://allegrolokalnie.pl/api/similar_offers',
            timeoutMs: Number.NaN,
          })
        ).rejects.toMatchObject({ statusCode: 429 });
        await expect(
          client.requestJson({
            url: 'https://allegrolokalnie.pl/api/similar_offers',
            timeoutMs: -1,
          })
        ).rejects.toMatchObject({ statusCode: 429 });

        // bypassWafCheck: true skips the 429 floor wait completely
        const bypassPromise = client.requestJson<{ ok: boolean }>({
          url: 'https://allegrolokalnie.pl/api/similar_offers',
          bypassWafCheck: true,
        });
        await vi.advanceTimersByTimeAsync(1_250);
        const bypassRes = await bypassPromise;
        expect(bypassRes).toEqual({ ok: true });
        expect(req).toHaveBeenCalledTimes(2);
      }
    });

    it('S4: clears wafState only on 2xx responses and never on 3xx redirects', async () => {
      const req = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 429,
          headers: {},
          body: 'allegrocaptcha',
        })
        .mockResolvedValueOnce({
          statusCode: 302,
          headers: { location: 'https://allegrolokalnie.pl/logowanie' },
          body: '',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: '<html>ok</html>',
        });

      const client = createClient({ requester: req });

      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/oferty' })
      ).rejects.toThrow(LokalnieWafError);
      expect(client.getWafStatus('allegrolokalnie.pl').blocked).toBe(true);

      // 302 with bypassWafCheck + allowRedirectResponse must NOT clear wafState
      const redirRes = await client.requestText({
        url: 'https://allegrolokalnie.pl/oferty',
        followRedirect: false,
        allowRedirectResponse: true,
        bypassWafCheck: true,
      });
      expect(redirRes.statusCode).toBe(302);
      expect(client.getWafStatus('allegrolokalnie.pl').blocked).toBe(true);

      // Clean 200 with bypassWafCheck clears wafState
      const okRes = await client.requestText({
        url: 'https://allegrolokalnie.pl/oferty',
        bypassWafCheck: true,
      });
      expect(okRes.statusCode).toBe(200);
      expect(client.getWafStatus('allegrolokalnie.pl')).toEqual({
        domain: 'allegrolokalnie.pl',
        blocked: false,
      });
    });

    it('S5: bounds hostPacing Map size, evicts idle entries without evicting queued hosts, and clears on destroy()', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-28T00:00:00Z'));

      let releaseQueued!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      const req = vi.fn<HttpRequester>().mockImplementation((opts) => {
        const url = String(opts.url);
        if (url.includes('queued-host.allegrolokalnie.pl')) {
          return new Promise((resolve) => {
            releaseQueued = resolve;
          });
        }
        return Promise.resolve({ statusCode: 200, headers: {}, body: 'ok' });
      });

      const client = new LokalnieHttpClient({
        requester: req,
        minRequestIntervalMs: 0,
        maxRetries: 0,
      });
      createdClients.push(client);

      // Hold 1 active queued host in hostPacing
      const activePromise = client.requestText({
        url: 'https://queued-host.allegrolokalnie.pl/item',
      });
      await vi.advanceTimersByTimeAsync(0);

      // Populate MAX_HOST_PACING_ENTRIES + 10 idle hosts without advancing TTL -> evicts oldest idle hosts, never queued host
      for (let i = 0; i < MAX_HOST_PACING_ENTRIES + 10; i++) {
        await client.requestText({ url: `https://host-${i}.example.test/ok` });
      }

      const internalMap = (client as unknown as { hostPacing: Map<string, { queuedRequests: number }> })
        .hostPacing;
      expect(internalMap.size).toBe(MAX_HOST_PACING_ENTRIES);
      expect(internalMap.get('queued-host.allegrolokalnie.pl')?.queuedRequests).toBe(1);
      expect(internalMap.has('host-0.example.test')).toBe(false);
      expect(internalMap.has(`host-${MAX_HOST_PACING_ENTRIES + 9}.example.test`)).toBe(true);

      // Advance past HOST_PACING_IDLE_TTL_MS and add one more host -> prunes all idle hosts
      await vi.advanceTimersByTimeAsync(HOST_PACING_IDLE_TTL_MS + 1);
      await client.requestText({ url: 'https://fresh-host.example.test/ok' });
      expect(internalMap.size).toBe(2); // queued-host + fresh-host
      expect(internalMap.get('queued-host.allegrolokalnie.pl')?.queuedRequests).toBe(1);

      releaseQueued({ statusCode: 200, headers: {}, body: 'done' });
      await activePromise;

      client.destroy();
      expect(internalMap.size).toBe(0);
    });

    it('Redirects: decouples followRedirect: false from manualRedirects, strips cross-origin headers, and guards Set-Cookie ingestion', async () => {
      // 1. followRedirect: false WITHOUT manualRedirects does NOT follow 302
      const noManualReq = vi.fn<HttpRequester>().mockResolvedValueOnce({
        statusCode: 302,
        headers: { location: 'https://allegrolokalnie.pl/logowanie' },
        body: '',
      });
      const client = createClient({ requester: noManualReq });

      await expect(
        client.requestText({
          url: 'https://allegrolokalnie.pl/konto',
          followRedirect: false,
        })
      ).rejects.toMatchObject({ statusCode: 302 });
      expect(noManualReq).toHaveBeenCalledTimes(1);

      noManualReq.mockResolvedValueOnce({
        statusCode: 302,
        headers: { location: 'https://allegrolokalnie.pl/logowanie' },
        body: '',
      });
      const allowed302 = await client.requestText({
        url: 'https://allegrolokalnie.pl/konto',
        followRedirect: false,
        allowRedirectResponse: true,
      });
      expect(allowed302.statusCode).toBe(302);
      expect(noManualReq).toHaveBeenCalledTimes(2);

      // 2. Cross-origin manual redirect strips sensitive headers and refuses off-domain Set-Cookie
      const seenHopHeaders: Array<Record<string, string>> = [];
      let hopCall = 0;
      const crossOriginReq = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        seenHopHeaders.push({ ...(opts.headers as Record<string, string>) });
        hopCall += 1;
        if (hopCall === 1) {
          return {
            statusCode: 302,
            headers: {
              location: 'https://cdn.other.example/redirected',
              'set-cookie': '_cmuid=legit_hop0; Path=/',
            },
            body: '',
          };
        }
        return {
          statusCode: 200,
          headers: {
            'content-type': 'text/plain',
            'set-cookie': '_ui_key=poisoned_off_domain; Path=/',
          },
          body: 'external ok',
          url: 'https://cdn.other.example/redirected',
        };
      });

      const redirectClient = createClient({ requester: crossOriginReq });
      await redirectClient.getCookieJar().setCookies('allegrolokalnie.pl', {
        _ui_key: 'SFMyNTY.original.secret',
      });

      const finalRes = await redirectClient.requestText({
        url: 'https://allegrolokalnie.pl/external-jump',
        method: 'POST',
        manualRedirects: true,
        headers: {
          'x-csrf-token': 'csrf-secret',
          authorization: 'Bearer secret-bearer',
          'proxy-authorization': 'Basic secret-proxy',
          'x-safe-header': 'keep-me',
        },
      });

      expect(finalRes.statusCode).toBe(200);
      expect(crossOriginReq).toHaveBeenCalledTimes(2);

      // Hop 0 (allegrolokalnie.pl) had sensitive headers + CookieJar cookie
      expect(seenHopHeaders[0]?.Cookie).toContain('_ui_key=SFMyNTY.original.secret');
      expect(seenHopHeaders[0]?.['x-csrf-token']).toBe('csrf-secret');
      expect(seenHopHeaders[0]?.authorization).toBe('Bearer secret-bearer');
      expect(seenHopHeaders[0]?.['proxy-authorization']).toBe('Basic secret-proxy');
      expect(seenHopHeaders[0]?.Origin).toBe('https://allegrolokalnie.pl');
      expect(seenHopHeaders[0]?.Referer).toBe('https://allegrolokalnie.pl/');

      // Hop 1 (cdn.other.example) must have ALL 6 sensitive headers stripped
      expect(seenHopHeaders[1]?.Cookie).toBeUndefined();
      expect(seenHopHeaders[1]?.cookie).toBeUndefined();
      expect(seenHopHeaders[1]?.['x-csrf-token']).toBeUndefined();
      expect(seenHopHeaders[1]?.authorization).toBeUndefined();
      expect(seenHopHeaders[1]?.['proxy-authorization']).toBeUndefined();
      expect(seenHopHeaders[1]?.Origin).toBeUndefined();
      expect(seenHopHeaders[1]?.Referer).toBeUndefined();
      expect(seenHopHeaders[1]?.['x-safe-header']).toBe('keep-me');

      // On-domain hop 0 Set-Cookie was ingested, off-domain final Set-Cookie was rejected
      expect(await redirectClient.getCookieJar().getCookie('allegrolokalnie.pl', '_cmuid')).toBe(
        'legit_hop0'
      );
      expect(await redirectClient.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'SFMyNTY.original.secret'
      );
    });

    it('probes mid-sleep 429 overflow past maxPacingWaitMs, mid-retry AbortSignal, and multi-hop same->cross->same redirect header isolation', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-28T00:00:00Z'));

      // 1. Mid-sleep 429 extending nextAllowedAt past maxPacingWaitMs fast-fails on wakeup
      let resolveSlow429!: (res: {
        statusCode: number;
        headers: Record<string, string>;
        body: string;
      }) => void;
      const floorReq = vi
        .fn<HttpRequester>()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSlow429 = resolve;
            })
        )
        .mockResolvedValueOnce({
          statusCode: 429,
          headers: { 'retry-after': '4' },
          body: '{"error":"short"}',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: '{"ok":true}',
        });

      const floorClient = createClient({
        requester: floorReq,
        maxRetries: 0,
        minRequestIntervalMs: 0,
        timeoutMs: 10_000,
      });

      const slowP = floorClient
        .requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers' })
        .catch((err) => err as unknown);
      const fastP = floorClient
        .requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers' })
        .catch((err) => err as unknown);
      expect(await fastP).toBeInstanceOf(LokalnieApiError);

      // Enters sleep for 4s (< 10s cap)
      const sleepingP = floorClient
        .requestJson({ url: 'https://allegrolokalnie.pl/api/similar_offers' })
        .catch((err) => err as unknown);

      // At T + 2s, slow request extends nextAllowedAt by +25s -> exceeds 10s cap
      await vi.advanceTimersByTimeAsync(2_000);
      resolveSlow429({
        statusCode: 429,
        headers: { 'retry-after': '25' },
        body: '{"error":"long"}',
      });
      expect(await slowP).toBeInstanceOf(LokalnieApiError);

      await vi.advanceTimersByTimeAsync(2_000);
      const wakeupErr = await sleepingP;
      expect(wakeupErr).toBeInstanceOf(LokalnieApiError);
      expect((wakeupErr as LokalnieApiError).statusCode).toBe(429);
      expect((wakeupErr as LokalnieApiError).message).toMatch(/exceeds 10000ms cap/);
      expect(floorReq).toHaveBeenCalledTimes(2);
      expect(floorClient.getRateLimitStatus('allegrolokalnie.pl')).toMatchObject({
        recentRequestsInWindow: 2,
        queuedRequests: 0,
      });

      // 2. AbortSignal aborted mid-retry backoff sleep stops immediately without attempt 2
      const retryAbortCtrl = new AbortController();
      const retryAbortReq = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 503,
        headers: { 'retry-after': '5' },
        body: 'unavailable',
      });
      const retryAbortClient = createClient({
        requester: retryAbortReq,
        maxRetries: 2,
        baseRetryDelayMs: 1_000,
        minRequestIntervalMs: 0,
      });

      const retryAbortPromise = retryAbortClient
        .requestText({
          url: 'https://allegrolokalnie.pl/oferty',
          signal: retryAbortCtrl.signal,
        })
        .catch((err) => err as unknown);
      await vi.advanceTimersByTimeAsync(0);
      expect(retryAbortReq).toHaveBeenCalledTimes(1);

      retryAbortCtrl.abort(new Error('aborted mid-retry'));
      const retryAbortErr = await retryAbortPromise;
      expect((retryAbortErr as Error).message).toBe('aborted mid-retry');
      expect(retryAbortReq).toHaveBeenCalledTimes(1);

      // 3. Multi-hop manualRedirects: same-origin -> cross-origin -> back to same-origin -> same-origin
      const bounceHeaders: Array<Record<string, string>> = [];
      let bounceHop = 0;
      const bounceReq = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        bounceHeaders.push({ ...(opts.headers as Record<string, string>) });
        bounceHop += 1;
        if (bounceHop === 1) {
          return {
            statusCode: 302,
            headers: {
              location: 'https://cdn.other.example/bounce',
              'set-cookie': '_cmuid=legit_hop0; Path=/',
            },
            body: '',
          };
        }
        if (bounceHop === 2) {
          return {
            statusCode: 302,
            headers: {
              location: 'https://allegrolokalnie.pl/back',
              'set-cookie': '_ui_key=evil_cross_origin; Path=/',
            },
            body: '',
          };
        }
        if (bounceHop === 3) {
          return {
            statusCode: 302,
            headers: { location: 'https://allegrolokalnie.pl/final' },
            body: '',
          };
        }
        return {
          statusCode: 200,
          headers: {},
          body: 'ok',
          url: 'https://allegrolokalnie.pl/final',
        };
      });

      const bounceClient = createClient({ requester: bounceReq });
      await bounceClient.getCookieJar().setCookies('allegrolokalnie.pl', {
        _ui_key: 'SFMyNTY.trusted',
      });

      const bounceRes = await bounceClient.requestText({
        url: 'https://allegrolokalnie.pl/start',
        method: 'POST',
        manualRedirects: true,
        headers: {
          'X-CSRF-Token': 'csrf-val',
          Authorization: 'Bearer auth-val',
          'Proxy-Authorization': 'Basic proxy-val',
          'X-Safe': 'preserved',
        },
      });
      expect(bounceRes.statusCode).toBe(200);
      expect(bounceReq).toHaveBeenCalledTimes(4);

      for (const hopHdrs of [bounceHeaders[1]!, bounceHeaders[2]!, bounceHeaders[3]!]) {
        expect(hopHdrs['X-CSRF-Token']).toBeUndefined();
        expect(hopHdrs.Authorization).toBeUndefined();
        expect(hopHdrs['Proxy-Authorization']).toBeUndefined();
        expect(hopHdrs.Origin).toBeUndefined();
        expect(hopHdrs.Referer).toBeUndefined();
        expect(hopHdrs['X-Safe']).toBe('preserved');
      }
      expect(bounceHeaders[1]!.Cookie).toBeUndefined();
      expect(bounceHeaders[2]!.Cookie).toBeUndefined();
      expect(await bounceClient.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'SFMyNTY.trusted'
      );
      expect(await bounceClient.getCookieJar().getCookie('allegrolokalnie.pl', '_cmuid')).toBe(
        'legit_hop0'
      );
    });
  });

  describe('CookieIngestGuard, blockedCookieNames & 2xx data-config Listener', () => {
    it('LokalnieCookieJar.ingestSetCookieHeaders honors blockedCookieNames for both updates and expirations', async () => {
      const jar = new LokalnieCookieJar();
      await jar.setCookies('allegrolokalnie.pl', {
        _ui_key: 'keep_ui_key',
        wdctx: 'old_wdctx',
      });

      const changed = await jar.ingestSetCookieHeaders(
        'allegrolokalnie.pl',
        [
          '_ui_key=evil_ui_key; Path=/; HttpOnly',
          'wdctx=new_wdctx; Path=/',
          '_cmuid=new_cmuid; Path=/',
        ],
        { blockedCookieNames: new Set(['_ui_key']) }
      );

      expect(changed).toEqual(['wdctx', '_cmuid']);
      expect(await jar.getCookie('allegrolokalnie.pl', '_ui_key')).toBe('keep_ui_key');
      expect(await jar.getCookie('allegrolokalnie.pl', 'wdctx')).toBe('new_wdctx');
      expect(await jar.getCookie('allegrolokalnie.pl', '_cmuid')).toBe('new_cmuid');

      // Blocked cookie cannot be deleted via Max-Age=0 either
      const changedOnExpire = await jar.ingestSetCookieHeaders(
        'allegrolokalnie.pl',
        ['_ui_key=; Max-Age=0; Path=/', 'wdctx=; Max-Age=0; Path=/'],
        { blockedCookieNames: new Set(['_ui_key']) }
      );
      expect(changedOnExpire).toEqual(['wdctx']);
      expect(await jar.getCookie('allegrolokalnie.pl', '_ui_key')).toBe('keep_ui_key');
      expect(await jar.getCookie('allegrolokalnie.pl', 'wdctx')).toBeUndefined();
    });

    it('LokalnieHttpClient cookieIngestGuard blocks false decisions, forwards blockedCookieNames, and invokes cookieUpdateListener on 2xx data-config HTML without Set-Cookie', async () => {
      const htmlWithDataConfig =
        '<html data-config="{}"><head><meta name="csrf-token" content="rot_1"></head></html>';

      const req = vi
        .fn<HttpRequester>()
        // 1. Guard returns false -> zero jar mutation, listener NOT called
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'set-cookie': ['_ui_key=evil_blocked; Path=/', 'wdctx=evil_w; Path=/'] },
          body: '<html>plain</html>',
        })
        // 2. Guard returns { allow: true, blockedCookieNames: Set(['_ui_key']) } -> wdctx updated, _ui_key preserved
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'set-cookie': ['_ui_key=evil_json; Path=/', 'wdctx=allowed_w; Path=/'] },
          body: JSON.stringify({ ok: true }),
        })
        // 3. 2xx data-config HTML WITHOUT Set-Cookie -> listener still triggered with changedNames=[]
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: htmlWithDataConfig,
        })
        // 4. 2xx plain HTML WITHOUT Set-Cookie and WITHOUT data-config -> listener NOT called
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: '<html>no config here</html>',
        })
        // 5. 500 error with Set-Cookie + data-config -> listener NOT called
        .mockResolvedValueOnce({
          statusCode: 500,
          headers: { 'set-cookie': ['wdctx=err_w; Path=/'] },
          body: htmlWithDataConfig,
        });

      const listener = vi.fn();
      const guard = vi.fn(async (_domain, meta) => {
        if (meta.body === '<html>plain</html>') {
          return false;
        }
        if (meta.statusCode === 200 && meta.body === JSON.stringify({ ok: true })) {
          return { allow: true, blockedCookieNames: new Set(['_ui_key']) };
        }
        return true;
      });

      const client = createClient({
        requester: req,
        maxRetries: 0,
        cookieUpdateListener: listener,
        cookieIngestGuard: guard,
      });
      await client.getCookieJar().setCookies('allegrolokalnie.pl', { _ui_key: 'trusted_key' });

      // 1. Blocked by guard returning false
      await client.requestText({ url: 'https://allegrolokalnie.pl/plain' });
      expect(await client.getCookieJar().getCookiesSnapshot('allegrolokalnie.pl')).toEqual({
        _ui_key: 'trusted_key',
      });
      expect(listener).not.toHaveBeenCalled();

      // 2. Partial block via blockedCookieNames
      await client.requestJson({ url: 'https://allegrolokalnie.pl/mobile_api', method: 'POST' });
      expect(await client.getCookieJar().getCookiesSnapshot('allegrolokalnie.pl')).toEqual({
        _ui_key: 'trusted_key',
        wdctx: 'allowed_w',
      });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenLastCalledWith(
        'allegrolokalnie.pl',
        { _ui_key: 'trusted_key', wdctx: 'allowed_w' },
        ['wdctx'],
        { statusCode: 200, body: JSON.stringify({ ok: true }) }
      );

      // 3. 2xx data-config HTML without Set-Cookie triggers listener
      await client.requestText({ url: 'https://allegrolokalnie.pl/oferta/123' });
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenLastCalledWith(
        'allegrolokalnie.pl',
        { _ui_key: 'trusted_key', wdctx: 'allowed_w' },
        [],
        { statusCode: 200, body: htmlWithDataConfig }
      );

      // 4. 2xx without Set-Cookie and without data-config does NOT trigger listener
      await client.requestText({ url: 'https://allegrolokalnie.pl/static' });
      expect(listener).toHaveBeenCalledTimes(2);

      // 5. Non-2xx (500) does NOT trigger listener even if data-config is present
      await expect(
        client.requestText({ url: 'https://allegrolokalnie.pl/error' })
      ).rejects.toThrow(LokalnieApiError);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(await client.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe('err_w');

      // Verify setCookieIngestGuard clears/replaces the guard
      client.setCookieIngestGuard(() => false);
      req.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'set-cookie': ['wdctx=blocked_after_set; Path=/'] },
        body: 'ok',
      });
      await client.requestText({ url: 'https://allegrolokalnie.pl/after-set' });
      expect(await client.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe('err_w');
    });

    it('LokalnieCookieJar and cookieIngestGuard honor preventDeletionCookieNames (blocking Max-Age=0 deletion while allowing non-empty updates)', async () => {
      const jar = new LokalnieCookieJar();
      await jar.setCookies('allegrolokalnie.pl', { _ui_key: 'keep_key', wdctx: 'old_w' });

      // 1. Direct CookieJar: blocks Max-Age=0 deletion for _ui_key, deletes wdctx, then allows non-empty _ui_key rotation
      const changedOnDelete = await jar.ingestSetCookieHeaders(
        'allegrolokalnie.pl',
        ['_ui_key=; Max-Age=0; Path=/', 'wdctx=; Max-Age=0; Path=/'],
        { preventDeletionCookieNames: new Set(['_ui_key']) }
      );
      expect(changedOnDelete).toEqual(['wdctx']);
      expect(await jar.getCookie('allegrolokalnie.pl', '_ui_key')).toBe('keep_key');
      expect(await jar.getCookie('allegrolokalnie.pl', 'wdctx')).toBeUndefined();

      const changedOnRotate = await jar.ingestSetCookieHeaders(
        'allegrolokalnie.pl',
        ['_ui_key=rotated_key; Path=/'],
        { preventDeletionCookieNames: new Set(['_ui_key']) }
      );
      expect(changedOnRotate).toEqual(['_ui_key']);
      expect(await jar.getCookie('allegrolokalnie.pl', '_ui_key')).toBe('rotated_key');

      // 2. LokalnieHttpClient forwards preventDeletionCookieNames from cookieIngestGuard
      const req = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'set-cookie': ['_ui_key=; Max-Age=0; Path=/', 'wdctx=w_next; Path=/'] },
          body: 'ok',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'set-cookie': ['_ui_key=fresh_key; Path=/'] },
          body: 'ok',
        });

      const listener = vi.fn();
      const client = createClient({
        requester: req,
        maxRetries: 0,
        cookieUpdateListener: listener,
        cookieIngestGuard: () => ({
          allow: true,
          preventDeletionCookieNames: new Set(['_ui_key']),
        }),
      });
      await client.getCookieJar().setCookies('allegrolokalnie.pl', { _ui_key: 'trusted_key' });

      await client.requestText({ url: 'https://allegrolokalnie.pl/step1' });
      expect(await client.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'trusted_key'
      );
      expect(await client.getCookieJar().getCookie('allegrolokalnie.pl', 'wdctx')).toBe('w_next');
      expect(listener).toHaveBeenLastCalledWith(
        'allegrolokalnie.pl',
        { _ui_key: 'trusted_key', wdctx: 'w_next' },
        ['wdctx'],
        { statusCode: 200, body: 'ok' }
      );

      await client.requestText({ url: 'https://allegrolokalnie.pl/step2' });
      expect(await client.getCookieJar().getCookie('allegrolokalnie.pl', '_ui_key')).toBe(
        'fresh_key'
      );
      expect(listener).toHaveBeenLastCalledWith(
        'allegrolokalnie.pl',
        { _ui_key: 'fresh_key', wdctx: 'w_next' },
        ['_ui_key'],
        { statusCode: 200, body: 'ok' }
      );
    });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LokalnieHttpClient,
  isWafChallengeResponse,
  validateImageUrl,
  validateResolvedHostIps,
  type HttpRequester,
} from '../../src/http/client.js';
import { LokalnieCookieJar, parseCookieString } from '../../src/http/cookie-jar.js';
import { LokalnieApiError, LokalnieError, LokalnieWafError } from '../../src/http/errors.js';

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
      });

      expect(res.statusCode).toBe(200);
      expect(seenHeaders[0]?.Cookie).toContain('_ui_key=active-token');
      expect(seenHeaders[1]?.Cookie).toBeUndefined();
      expect(seenHeaders[1]?.cookie).toBeUndefined();
    });
  });
});

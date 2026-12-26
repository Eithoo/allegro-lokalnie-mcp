import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MAX_REQUESTS_PER_MINUTE,
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  DEFAULT_WAF_COOLDOWN_MS,
  DEFAULT_WAF_COOLDOWN_STEPS_MS,
  LokalnieHttpClient,
  detectWafChallenge,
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
    vi.useRealTimers();
    vi.restoreAllMocks();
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
});

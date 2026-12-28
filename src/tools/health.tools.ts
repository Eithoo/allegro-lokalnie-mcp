/**
 * @fileoverview MCP diagnostic and system health tool (`check_health`) for `allegro-lokalnie-mcp`.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SessionAlertNotifier } from '../auth/alerts.js';
import type { AuthManager } from '../auth/manager.js';
import { ExecFileSessionRefreshProvider } from '../auth/refresh-providers.js';
import { AuthStorage, type AuthStoreData } from '../auth/storage.js';
import {
  DEFAULT_DOMAIN,
  resolveSingleDomain,
  SUPPORTED_DOMAINS,
  type LokalnieDomain,
} from '../config/domains.js';
import { resolveToolMode, type LokalnieToolMode } from '../config/tool-mode.js';
import { LokalnieHttpClient, type RateLimitStatus, type WafStatus } from '../http/client.js';
import { parseCookieString } from '../http/cookie-jar.js';
import { LokalnieApiError, LokalnieWafError } from '../http/errors.js';
import { maskProxyUrl, redactSensitiveText } from '../utils/redact.js';
import { SERVER_VERSION } from '../version.js';
import { executeToolHandler, normalizeToolPrefix, type RegisterToolsOptions } from './response.js';

export const PROBE_TIMEOUT_MS = 3_000;

export const checkHealthToolParameters = {
  probe_network: z
    .boolean()
    .optional()
    .default(false)
    .describe('Perform a lightweight 3s upstream GET /oferty probe to verify connectivity and WAF state'),
  domain: z
    .string()
    .optional()
    .default(DEFAULT_DOMAIN)
    .describe('Target domain for diagnostics probe (default: allegrolokalnie.pl)'),
};

export interface HealthMemoryUsage {
  readonly heapUsed: number;
  readonly heapTotal: number;
  readonly rss: number;
}

export interface HealthProbeResult {
  readonly success: boolean;
  readonly statusCode: number;
  readonly latencyMs: number;
  readonly domain: string;
  readonly error?: string;
}

export interface DomainAuthHealth {
  readonly authenticated: boolean;
  readonly source: 'env' | 'stored' | 'none';
  readonly userId?: string;
  readonly expiresAt?: string;
  readonly verifiedAt?: string;
}

export interface HealthAutoRefreshSummary {
  readonly configuredMode: 'custom' | 'cmd' | 'disabled';
  readonly webhookConfigured: boolean;
  readonly webhookUrl: string | null;
  readonly keepAliveEnabled: boolean;
  readonly cooldownActive: boolean;
  readonly cooldownUntil?: string;
  readonly requiresManualIntervention: boolean;
  readonly lastError?: string;
}

export interface HealthCheckReport {
  readonly status: 'ok' | 'degraded';
  readonly version: string;
  readonly uptime: number;
  readonly nodeVersion: string;
  readonly memory: HealthMemoryUsage;
  readonly toolMode: LokalnieToolMode;
  readonly proxyConfigured: boolean;
  readonly proxyUrl: string | null;
  readonly liveBiddingEnabled: boolean;
  readonly authStatus: Record<string, DomainAuthHealth>;
  readonly wafStatus: Record<string, WafStatus>;
  readonly rateLimit: Record<string, RateLimitStatus>;
  readonly autoRefresh: HealthAutoRefreshSummary;
  readonly probeResult?: HealthProbeResult;
}

export interface HealthCheckOptions {
  readonly probeNetwork?: boolean;
  readonly domain?: string;
  readonly toolMode?: LokalnieToolMode;
  readonly httpClient?: LokalnieHttpClient;
  readonly authStorage?: AuthStorage;
  readonly authManager?: AuthManager;
  readonly alertNotifier?: SessionAlertNotifier;
}

export interface HealthToolsContext {
  readonly httpClient: LokalnieHttpClient;
  readonly authStorage: AuthStorage;
  readonly toolMode: LokalnieToolMode;
  readonly authManager?: AuthManager;
}

/**
 * Executes a diagnostics & health report, optionally probing upstream reachability.
 */
export async function performHealthCheck(
  options: HealthCheckOptions = {}
): Promise<HealthCheckReport> {
  const toolMode = resolveToolMode(options.toolMode);
  const ownsHttpClient = !options.httpClient;
  const httpClient = options.httpClient ?? new LokalnieHttpClient({ baseRetryDelayMs: 0 });
  const authStorage = options.authStorage ?? new AuthStorage();

  let overallStatus: 'ok' | 'degraded' = 'ok';

  try {
    const mem = process.memoryUsage();
    const memory: HealthMemoryUsage = {
      heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      heapTotal: Number((mem.heapTotal / (1024 * 1024)).toFixed(2)),
      rss: Number((mem.rss / (1024 * 1024)).toFixed(2)),
    };

    const rawProxy = httpClient.getProxyUrl() ?? process.env.LOKALNIE_PROXY_URL;
    const proxyConfigured = Boolean(rawProxy && rawProxy.trim().length > 0);
    const proxyUrl = proxyConfigured ? maskProxyUrl(rawProxy!.trim()) : null;

    let storeData: AuthStoreData;
    try {
      storeData = await authStorage.load();
    } catch {
      storeData = { version: 1, sessions: {} };
    }

    const rawEnvCookie = process.env.LOKALNIE_SESSION_COOKIE?.trim();
    const hasEnvCookie = Boolean(rawEnvCookie);
    let hasValidEnvCookie = false;
    if (rawEnvCookie) {
      try {
        hasValidEnvCookie = Boolean(parseCookieString(rawEnvCookie).cookies._ui_key);
      } catch {
        hasValidEnvCookie = false;
      }
    }

    const nowMs = Date.now();
    const authStatus: Record<string, DomainAuthHealth> = {};
    const wafStatus: Record<string, WafStatus> = {};
    const rateLimit: Record<string, RateLimitStatus> = {};

    for (const domain of SUPPORTED_DOMAINS) {
      const stored = storeData.sessions[domain];
      const hasValidStored = Boolean(
        stored?.cookies?._ui_key && stored?.userId && stored.expiresAt > nowMs
      );
      if (hasEnvCookie) {
        authStatus[domain] = {
          authenticated: hasValidEnvCookie,
          source: 'env',
        };
      } else {
        authStatus[domain] = {
          authenticated: hasValidStored,
          source: hasValidStored ? 'stored' : 'none',
          ...(stored?.userId ? { userId: stored.userId } : {}),
          ...(stored?.expiresAt ? { expiresAt: new Date(stored.expiresAt).toISOString() } : {}),
          ...(stored?.verifiedAt ? { verifiedAt: new Date(stored.verifiedAt).toISOString() } : {}),
        };
      }
      wafStatus[domain] = httpClient.getWafStatus(domain);
      rateLimit[domain] = httpClient.getRateLimitStatus(domain);
    }

    let probeResult: HealthProbeResult | undefined;
    if (options.probeNetwork) {
      const start = performance.now();
      let targetDomain: LokalnieDomain = DEFAULT_DOMAIN;
      let probeTimer: ReturnType<typeof setTimeout> | undefined;

      try {
        targetDomain = resolveSingleDomain(options.domain ?? DEFAULT_DOMAIN);
        const controller = new AbortController();
        const probePromise = httpClient.requestText({
          url: `https://${targetDomain}/oferty`,
          method: 'GET',
          domain: targetDomain,
          timeoutMs: PROBE_TIMEOUT_MS,
          maxRetries: 0,
          bypassWafCheck: true,
          signal: controller.signal,
        });
        probePromise.catch(() => undefined);

        const timeoutPromise = new Promise<never>((_, reject) => {
          probeTimer = setTimeout(() => {
            const timeoutErr = new Error(`Network probe timed out after ${PROBE_TIMEOUT_MS}ms`);
            controller.abort(timeoutErr);
            reject(timeoutErr);
          }, PROBE_TIMEOUT_MS);
          if (typeof probeTimer.unref === 'function') {
            probeTimer.unref();
          }
        });

        const response = await Promise.race([probePromise, timeoutPromise]);
        const latencyMs = Math.round(performance.now() - start);
        const isSuccess = response.statusCode >= 200 && response.statusCode < 400;
        probeResult = {
          success: isSuccess,
          statusCode: response.statusCode,
          latencyMs,
          domain: targetDomain,
        };
        if (!isSuccess) {
          overallStatus = 'degraded';
        }
      } catch (error) {
        const latencyMs = Math.round(performance.now() - start);
        const statusCode =
          error instanceof LokalnieWafError || error instanceof LokalnieApiError
            ? error.statusCode
            : 0;
        const rawErrMsg = error instanceof Error ? error.message : String(error);
        probeResult = {
          success: false,
          statusCode,
          latencyMs,
          domain: targetDomain,
          error: redactSensitiveText(rawErrMsg, rawProxy),
        };
        overallStatus = 'degraded';
      } finally {
        if (probeTimer !== undefined) {
          clearTimeout(probeTimer);
        }
        wafStatus[targetDomain] = httpClient.getWafStatus(targetDomain);
        rateLimit[targetDomain] = httpClient.getRateLimitStatus(targetDomain);
      }
    }

    if (Object.values(wafStatus).some((w) => w.blocked)) {
      overallStatus = 'degraded';
    }

    let targetHealthDomain: LokalnieDomain = DEFAULT_DOMAIN;
    try {
      targetHealthDomain = resolveSingleDomain(options.domain ?? DEFAULT_DOMAIN);
    } catch {
      targetHealthDomain = DEFAULT_DOMAIN;
    }

    const provider = httpClient.getSessionRefreshProvider();
    const configuredMode: HealthAutoRefreshSummary['configuredMode'] =
      provider instanceof ExecFileSessionRefreshProvider
        ? 'cmd'
        : provider
          ? 'custom'
          : process.env.LOKALNIE_AUTH_REFRESH_CMD?.trim()
            ? 'cmd'
            : 'disabled';

    const alertNotifier =
      options.alertNotifier ?? options.authManager?.getAlertNotifier() ?? new SessionAlertNotifier();
    const rawKeepAlive = process.env.LOKALNIE_KEEPALIVE_INTERVAL_MS?.trim();
    const keepAliveEnvActive = Boolean(
      rawKeepAlive && /^\d+$/.test(rawKeepAlive) && Number.parseInt(rawKeepAlive, 10) > 0
    );
    const keepAliveEnabled = options.authManager
      ? options.authManager.isKeepAliveEnabled()
      : keepAliveEnvActive;

    const arState = storeData.autoRefresh?.[targetHealthDomain];
    const cooldownActive = Boolean(arState?.cooldownUntil && arState.cooldownUntil > nowMs);
    const autoRefresh: HealthAutoRefreshSummary = {
      configuredMode,
      webhookConfigured: alertNotifier.isEnabled(),
      webhookUrl: alertNotifier.getMaskedWebhookUrl() ?? null,
      keepAliveEnabled,
      cooldownActive,
      ...(arState?.cooldownUntil !== undefined
        ? { cooldownUntil: new Date(arState.cooldownUntil).toISOString() }
        : {}),
      requiresManualIntervention: Boolean(arState?.requiresManualIntervention),
      ...(arState?.lastError
        ? { lastError: redactSensitiveText(arState.lastError, rawProxy) }
        : {}),
    };

    return {
      status: overallStatus,
      version: SERVER_VERSION,
      uptime: Number(process.uptime().toFixed(2)),
      nodeVersion: process.version,
      memory,
      toolMode,
      proxyConfigured,
      proxyUrl,
      liveBiddingEnabled: process.env.LOKALNIE_ALLOW_LIVE_BIDDING?.trim().toLowerCase() === 'true',
      authStatus,
      wafStatus,
      rateLimit,
      autoRefresh,
      ...(probeResult ? { probeResult } : {}),
    };
  } finally {
    if (ownsHttpClient) {
      httpClient.destroy();
    }
  }
}

/**
 * Registers the `check_health` diagnostic tool on the MCP server instance (`full` mode).
 */
export function registerHealthTools(
  server: McpServer,
  context: HealthToolsContext,
  options: RegisterToolsOptions = {}
): void {
  const prefix = normalizeToolPrefix(options.toolPrefix);

  server.registerTool(
    `${prefix}check_health`,
    {
      title: 'Check Health',
      description:
        '[No login required] Diagnostics and system health report for allegro-lokalnie-mcp: version, Node runtime, memory, tool mode, masked proxy status, live-bidding policy flag, auth session state, WAF cooldown state, per-host rate-limit pacing state, and optional 3s network probe.',
      inputSchema: checkHealthToolParameters,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ probe_network, domain }) =>
      executeToolHandler(() =>
        performHealthCheck({
          probeNetwork: probe_network,
          domain,
          toolMode: context.toolMode,
          httpClient: context.httpClient,
          authStorage: context.authStorage,
          authManager: context.authManager,
        })
      )
  );
}

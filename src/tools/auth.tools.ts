/**
 * @fileoverview MCP tool registrations for Allegro Lokalnie session authentication.
 *
 * Exact 4-tool OLX parity:
 * - `login_start`
 * - `login_complete`
 * - `get_auth_status`
 * - `logout`
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AuthManager } from '../auth/manager.js';
import { DEFAULT_DOMAIN, resolveSingleDomain } from '../config/domains.js';
import { executeToolHandler, normalizeToolPrefix, type RegisterToolsOptions } from './response.js';

/**
 * Registers the 4 authentication tools (`login_start`, `login_complete`, `get_auth_status`, `logout`).
 */
export function registerAuthTools(
  server: McpServer,
  authManager: AuthManager,
  options: RegisterToolsOptions = {}
): void {
  const prefix = normalizeToolPrefix(options.toolPrefix);

  server.registerTool(
    `${prefix}login_start`,
    {
      title: 'Start Allegro Lokalnie Login',
      description:
        '[Auth setup — only for login-required tools] Returns Allegro Lokalnie OAuth login URLs and step-by-step instructions for importing an _ui_key cookie, Cookie header, DevTools cURL, or callback URL via login_complete.',
      inputSchema: {
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe('Target marketplace domain (default: allegrolokalnie.pl)'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ domain }) =>
      executeToolHandler(async () => {
        const result = authManager.startLogin(resolveSingleDomain(domain));
        if (!prefix) {
          return result;
        }
        return {
          ...result,
          instructions: result.instructions.replaceAll('login_complete', `${prefix}login_complete`),
        };
      })
  );

  server.registerTool(
    `${prefix}login_complete`,
    {
      title: 'Complete Allegro Lokalnie Login',
      description:
        '[Auth setup — only for login-required tools] Imports and live-verifies an Allegro Lokalnie session from a raw _ui_key cookie value, Cookie header, DevTools cURL command, or OAuth callback URL.',
      inputSchema: {
        credential: z
          .string()
          .min(1)
          .optional()
          .describe('Raw _ui_key value, Cookie header string, DevTools cURL command, or callback URL'),
        redirect_url_or_code: z
          .string()
          .min(1)
          .optional()
          .describe('Alias for credential (matches olx-mcp-light parameter naming)'),
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe('Target marketplace domain (default: allegrolokalnie.pl)'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ credential, redirect_url_or_code, domain }) =>
      executeToolHandler(() =>
        authManager.completeLogin(
          {
            credential,
            redirectUrlOrCode: redirect_url_or_code,
          },
          resolveSingleDomain(domain)
        )
      )
  );

  server.registerTool(
    `${prefix}get_auth_status`,
    {
      title: 'Get Auth Status',
      description:
        '[No login required] Checks whether an authenticated Allegro Lokalnie session is configured (via LOKALNIE_SESSION_COOKIE or ~/.allegro-lokalnie/auth.json), optionally verifying it remotely.',
      inputSchema: {
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe('Target marketplace domain (default: allegrolokalnie.pl)'),
        verify_remote: z
          .boolean()
          .default(false)
          .describe('When true, validates the session live against /konto/oferty/obserwowane'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ domain, verify_remote }) =>
      executeToolHandler(() =>
        authManager.getAuthStatus(resolveSingleDomain(domain), verify_remote)
      )
  );

  server.registerTool(
    `${prefix}logout`,
    {
      title: 'Log Out',
      description:
        '[Auth setup — only for login-required tools] Clears stored Allegro Lokalnie session cookies and CSRF tokens from ~/.allegro-lokalnie/auth.json and the in-memory CookieJar.',
      inputSchema: {
        domain: z
          .string()
          .optional()
          .describe('Optional domain to clear. If omitted, clears all stored sessions.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ domain }) =>
      executeToolHandler(() =>
        authManager.logout(domain ? resolveSingleDomain(domain) : undefined)
      )
  );
}

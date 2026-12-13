/**
 * @fileoverview Subprocess-based `SessionRefreshProvider` using `execFile` (`shell: false`)
 * for unattended external cookie/session refresh commands.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { LokalnieDomain } from '../config/domains.js';
import type {
  SessionRefreshProvider,
  SessionRefreshReason,
  SessionRefreshResult,
} from '../http/client.js';
import { LokalnieAuthError } from '../http/errors.js';
import { redactSensitiveText } from '../utils/formatters.js';
import { logger } from '../utils/logger.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_REFRESH_CMD_TIMEOUT_MS = 30_000;
export const MIN_REFRESH_TIMEOUT_MS = 1_000;
export const MAX_REFRESH_TIMEOUT_MS = 2_147_483_647;

function clampRefreshTimeoutMs(rawTimeoutMs: number | undefined, source: string): number {
  if (rawTimeoutMs === undefined) {
    return DEFAULT_REFRESH_CMD_TIMEOUT_MS;
  }

  if (!Number.isFinite(rawTimeoutMs) || rawTimeoutMs <= 0) {
    logger.warn(`Ignoring non-positive or invalid ${source}; using default`, {
      defaultMs: DEFAULT_REFRESH_CMD_TIMEOUT_MS,
    });
    return DEFAULT_REFRESH_CMD_TIMEOUT_MS;
  }

  const truncated = Math.trunc(rawTimeoutMs);
  if (truncated < MIN_REFRESH_TIMEOUT_MS) {
    logger.warn(`Clamping ${source} below minimum; using minimum`, {
      minMs: MIN_REFRESH_TIMEOUT_MS,
    });
    return MIN_REFRESH_TIMEOUT_MS;
  }

  if (truncated > MAX_REFRESH_TIMEOUT_MS) {
    logger.warn(`Clamping ${source} above 32-bit timer limit; using maximum`, {
      maxMs: MAX_REFRESH_TIMEOUT_MS,
    });
    return MAX_REFRESH_TIMEOUT_MS;
  }

  return truncated;
}

const SHELL_METACHAR_PATTERN = /(&&|\|\||[;|&`<>]|\$\(|\$\{|\r|\n|\0)/;

export interface ParsedRefreshCommandSpec {
  readonly command: string;
  readonly args: string[];
}

export interface ExecFileOutput {
  stdout: string | Buffer;
  stderr: string | Buffer;
}

export interface ExecFileExecutorOptions {
  shell: false;
  timeout: number;
  maxBuffer: number;
  env: NodeJS.ProcessEnv;
}

export type ExecFileExecutor = (
  command: string,
  args: readonly string[],
  options: ExecFileExecutorOptions
) => Promise<ExecFileOutput>;

export interface ExecFileSessionRefreshProviderOptions {
  commandSpec: string;
  timeoutMs?: number;
  executor?: ExecFileExecutor;
}

const defaultExecFileExecutor: ExecFileExecutor = (command, args, options) =>
  execFileAsync(command, [...args], {
    ...options,
    encoding: 'utf8',
    windowsHide: true,
  });

/**
 * Parses a refresh command specification into an executable and argument vector.
 * Accepts either:
 * - A JSON array of non-empty strings (e.g. `'["/usr/local/bin/refresh.sh", "--fast"]'`)
 * - A plain executable path without shell metacharacters.
 *
 * @throws {LokalnieAuthError} On empty specs, malformed JSON arrays, or shell metacharacters.
 */
export function parseRefreshCommandSpec(raw: string): ParsedRefreshCommandSpec {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    throw new LokalnieAuthError(
      'Refresh command specification cannot be empty. Pass a plain executable path or a JSON argv array (e.g. ["/path/to/script", "--arg"]).'
    );
  }

  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new LokalnieAuthError(
        'Invalid JSON argv array in refresh command specification. Pass a plain executable path or a valid JSON array of non-empty strings (e.g. ["/path/to/script", "--arg"]).'
      );
    }

    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.some((entry) => typeof entry !== 'string' || entry.trim().length === 0 || entry.includes('\0'))
    ) {
      throw new LokalnieAuthError(
        'Refresh command JSON argv array must be a non-empty array of non-empty strings. Pass a plain executable path or a valid JSON argv array (e.g. ["/path/to/script", "--arg"]).'
      );
    }

    const [first, ...rest] = parsed as string[];
    return {
      command: first!.trim(),
      args: rest,
    };
  }

  if (SHELL_METACHAR_PATTERN.test(trimmed)) {
    throw new LokalnieAuthError(
      'Shell metacharacters (&&, ||, ;, |, &, `, $(), >, <) are not allowed in refresh command specification because shell evaluation is disabled. Pass a plain executable path or a JSON argv array (e.g. ["/path/to/script", "--arg"]).'
    );
  }

  return {
    command: trimmed,
    args: [],
  };
}

function parseRefreshStdout(rawStdout: string): SessionRefreshResult | undefined {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    // Valid push-style script that updated auth.json directly on exit 0
    return undefined;
  }

  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new LokalnieAuthError('Refresh command returned malformed JSON payload.');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LokalnieAuthError('Refresh command JSON output must be an object.');
    }

    const record = parsed as Record<string, unknown>;
    const rawCredential =
      typeof record.credential === 'string' && record.credential.trim().length > 0
        ? record.credential.trim()
        : typeof record.cookie === 'string' && record.cookie.trim().length > 0
          ? record.cookie.trim()
          : undefined;

    if (!rawCredential) {
      throw new LokalnieAuthError(
        'Refresh command JSON output must contain a non-empty "credential" or "cookie" string.'
      );
    }

    const userAgent =
      typeof record.userAgent === 'string' && record.userAgent.trim().length > 0
        ? record.userAgent.trim()
        : undefined;

    const expiresAtMs =
      typeof record.expiresAtMs === 'number' &&
      Number.isFinite(record.expiresAtMs) &&
      record.expiresAtMs > 0
        ? record.expiresAtMs
        : undefined;

    return {
      credential: rawCredential,
      ...(userAgent !== undefined ? { userAgent } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    };
  }

  return { credential: trimmed };
}

/**
 * `SessionRefreshProvider` implementation that executes a configured local command
 * via `execFile` (`shell: false`) to obtain fresh session credentials or trigger an
 * out-of-band `auth.json` update.
 */
export class ExecFileSessionRefreshProvider implements SessionRefreshProvider {
  private readonly command: string;
  private readonly baseArgs: readonly string[];
  private readonly timeoutMs: number;
  private readonly executor: ExecFileExecutor;

  constructor(options: ExecFileSessionRefreshProviderOptions) {
    const parsed = parseRefreshCommandSpec(options.commandSpec);
    this.command = parsed.command;
    this.baseArgs = parsed.args;
    this.timeoutMs = clampRefreshTimeoutMs(options.timeoutMs, 'options.timeoutMs');
    this.executor = options.executor ?? defaultExecFileExecutor;
  }

  private sanitizeCommandErrorText(text: string): string {
    let sanitized = text.replace(/Command failed:[^\r\n]*/g, 'Command failed: [redacted-command]');

    const sensitiveTokens = Array.from(
      new Set(
        [this.command, ...this.baseArgs].filter((token) => token.trim().length >= 3)
      )
    ).sort((a, b) => b.length - a.length);

    for (const token of sensitiveTokens) {
      if (sanitized.includes(token)) {
        sanitized = sanitized.split(token).join('[redacted]');
      }
    }

    return redactSensitiveText(sanitized);
  }

  public async refreshSession(context: {
    domain: LokalnieDomain;
    reason: SessionRefreshReason;
  }): Promise<SessionRefreshResult | undefined> {
    const args = [
      ...this.baseArgs,
      '--platform=allegro_lokalnie',
      `--domain=${context.domain}`,
      `--reason=${context.reason}`,
    ];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LOKALNIE_REFRESH_DOMAIN: context.domain,
      LOKALNIE_REFRESH_REASON: context.reason,
    };

    let output: ExecFileOutput;
    try {
      output = await this.executor(this.command, args, {
        shell: false,
        timeout: this.timeoutMs,
        maxBuffer: 1024 * 1024,
        env,
      });
    } catch (error) {
      const errMeta = error as {
        code?: string | number;
        killed?: boolean;
        signal?: string | null;
        stderr?: string | Buffer;
        message?: string;
      };
      const timedOut =
        errMeta.killed === true ||
        errMeta.code === 'ETIMEDOUT' ||
        errMeta.signal === 'SIGTERM';
      const rawStderr =
        typeof errMeta.stderr === 'string'
          ? errMeta.stderr
          : Buffer.isBuffer(errMeta.stderr)
            ? errMeta.stderr.toString('utf8')
            : '';
      const sanitizedStderr = rawStderr.trim()
        ? this.sanitizeCommandErrorText(rawStderr.trim()).slice(0, 500)
        : '';

      logger.error('Session refresh command execution failed', {
        domain: context.domain,
        reason: context.reason,
        timedOut,
        ...(errMeta.code !== undefined ? { code: errMeta.code } : {}),
        ...(errMeta.signal ? { signal: errMeta.signal } : {}),
        ...(sanitizedStderr ? { stderr: sanitizedStderr } : {}),
        error: this.sanitizeCommandErrorText(
          error instanceof Error ? error.message : String(error)
        ),
      });

      throw new LokalnieAuthError(
        `Session refresh command failed for ${context.domain} (${context.reason})${
          timedOut ? ` after ${this.timeoutMs}ms timeout` : ''
        }.`
      );
    }

    const stdoutText =
      typeof output.stdout === 'string'
        ? output.stdout
        : Buffer.isBuffer(output.stdout)
          ? output.stdout.toString('utf8')
          : '';

    return parseRefreshStdout(stdoutText);
  }
}

/**
 * Instantiates an {@link ExecFileSessionRefreshProvider} from
 * `LOKALNIE_AUTH_REFRESH_CMD` and `LOKALNIE_AUTH_REFRESH_TIMEOUT_MS` when configured.
 */
export function createDefaultRefreshProviderFromEnv(): SessionRefreshProvider | undefined {
  const commandSpec = process.env.LOKALNIE_AUTH_REFRESH_CMD?.trim();
  if (!commandSpec) {
    return undefined;
  }

  const rawTimeout = process.env.LOKALNIE_AUTH_REFRESH_TIMEOUT_MS?.trim();
  let timeoutMs = DEFAULT_REFRESH_CMD_TIMEOUT_MS;
  if (rawTimeout) {
    if (/^\d+$/.test(rawTimeout)) {
      timeoutMs = clampRefreshTimeoutMs(
        Number.parseInt(rawTimeout, 10),
        'LOKALNIE_AUTH_REFRESH_TIMEOUT_MS'
      );
    } else {
      logger.warn('Ignoring invalid LOKALNIE_AUTH_REFRESH_TIMEOUT_MS; using default', {
        defaultMs: DEFAULT_REFRESH_CMD_TIMEOUT_MS,
      });
    }
  }

  return new ExecFileSessionRefreshProvider({
    commandSpec,
    timeoutMs,
  });
}

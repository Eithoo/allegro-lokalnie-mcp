/**
 * @fileoverview Stderr-isolated structured logger for `allegro-lokalnie-mcp`.
 *
 * CRITICAL MCP INVARIANT:
 * Model Context Protocol servers communicating over `StdioServerTransport` must
 * reserve `process.stdout` exclusively for newline-delimited JSON-RPC 2.0 messages.
 * Every diagnostic log line is written strictly to `process.stderr` with secret redaction.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
});

function redactLogText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^/\s@]+)@/gi, '$1:***@')
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: ***')
    .replace(/(_ui_key=|wdctx=|_cmuid=)[^;\s"']+/gi, '$1***')
    .replace(/"(_ui_key|wdctx|_cmuid)"\s*:\s*"[^"]*"/gi, '"$1":"***"')
    .replace(/(x-csrf-token|csrf-token|_csrf_token)(["']?\s*[:=]\s*["']?)([^;\s"',}]+)/gi, '$1$2***')
    .replace(/SFMyNTY\.[A-Za-z0-9_+=/.-]+/g, 'SFMyNTY.***');
}

function getConfiguredLevel(): LogLevel {
  const rawLevel = (process.env.LOKALNIE_LOG_LEVEL ?? 'info').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(LEVEL_PRIORITY, rawLevel)
    ? (rawLevel as LogLevel)
    : 'info';
}

function formatMetadata(meta: unknown): string {
  if (meta === undefined) {
    return '';
  }
  if (meta instanceof Error) {
    return ` ${redactLogText(`${meta.name}: ${meta.message}`)}`;
  }
  try {
    return ` ${redactLogText(JSON.stringify(meta))}`;
  } catch {
    return ` ${redactLogText(String(meta))}`;
  }
}

function writeStderr(level: Exclude<LogLevel, 'silent'>, message: string, meta?: unknown): void {
  const currentLevel = getConfiguredLevel();
  if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[currentLevel]) {
    return;
  }

  const timestamp = new Date().toISOString();
  const suffix = formatMetadata(meta);
  process.stderr.write(
    `[${timestamp}] [allegro-lokalnie-mcp:${level.toUpperCase()}] ${redactLogText(message)}${suffix}\n`
  );
}

/**
 * Application logger writing strictly to `process.stderr`.
 */
export const logger = Object.freeze({
  debug(message: string, meta?: unknown): void {
    writeStderr('debug', message, meta);
  },
  info(message: string, meta?: unknown): void {
    writeStderr('info', message, meta);
  },
  warn(message: string, meta?: unknown): void {
    writeStderr('warn', message, meta);
  },
  error(message: string, meta?: unknown): void {
    writeStderr('error', message, meta);
  },
});

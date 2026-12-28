/**
 * @fileoverview Shared MCP tool response formatting and error boundary helpers.
 *
 * Mirrors `olx-mcp-light/src/tools/response.ts` so composed multi-MCP tools
 * emit identical JSON/Image content blocks and structured `isError: true` payloads.
 */

import { LokalnieError } from '../http/errors.js';
import { redactSensitiveText } from '../utils/redact.js';

/**
 * Shared options for MCP tool registration helpers.
 */
export interface RegisterToolsOptions {
  /** Optional prefix prepended to every registered MCP tool name (e.g. `'lokalnie_'`). */
  toolPrefix?: string;
}

/**
 * Validates and normalizes an optional MCP tool name prefix.
 *
 * @throws {LokalnieError} With code `INVALID_PARAMETERS` if `toolPrefix` contains invalid characters.
 */
export function normalizeToolPrefix(toolPrefix?: string): string {
  if (toolPrefix === undefined) {
    return '';
  }
  const trimmed = toolPrefix.trim();
  if (!trimmed) {
    return '';
  }
  if (!/^[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    throw new LokalnieError(
      `Invalid toolPrefix "${toolPrefix}". Only alphanumeric characters, underscores, hyphens, and dots are allowed.`,
      'INVALID_PARAMETERS'
    );
  }
  return trimmed;
}

/**
 * Standard MCP tool text content block.
 */
export interface ToolTextContent {
  readonly type: 'text';
  readonly text: string;
}

/**
 * Standard MCP tool image content block (base64-encoded image for multimodal AI agents).
 */
export interface ToolImageContent {
  readonly type: 'image';
  readonly data: string;
  readonly mimeType: string;
}

/**
 * Union of MCP content blocks returned by `allegro-lokalnie-mcp` tool handlers.
 */
export type ToolContentBlock = ToolTextContent | ToolImageContent;

/**
 * Standard MCP `CallToolResult` shape returned by tool handlers.
 */
export interface ToolExecutionResult {
  readonly [key: string]: unknown;
  readonly isError?: boolean;
  readonly content: [ToolTextContent, ...ToolContentBlock[]];
}

/**
 * Wrapper returned by tool operations that attach extra MCP content blocks (such as listing images).
 */
export interface ToolPayloadWithContent<T = unknown> {
  readonly __isToolPayloadWithContent: true;
  readonly data: T;
  readonly extraContent: ToolContentBlock[];
}

/**
 * Pairs a primary JSON data payload with additional MCP content blocks.
 */
export function withExtraContent<T>(
  data: T,
  extraContent: ToolContentBlock[]
): ToolPayloadWithContent<T> {
  return {
    __isToolPayloadWithContent: true,
    data,
    extraContent,
  };
}

/**
 * Formats a successful tool execution payload as pretty-printed JSON inside `content[0]`.
 */
export function toToolSuccess(
  data: unknown,
  extraContent: ToolContentBlock[] = []
): ToolExecutionResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data, null, 2),
      },
      ...extraContent,
    ],
  };
}

/**
 * Formats an operational or unexpected exception into a structured MCP `isError: true` response.
 */
export function toToolError(error: unknown): ToolExecutionResult {
  const payload =
    error instanceof LokalnieError
      ? error.toJSON()
      : {
          error: true,
          code: 'UNKNOWN_ERROR',
          message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        };
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * Wraps an asynchronous tool callback with standardized MCP success and error formatting.
 */
export async function executeToolHandler<T>(
  operation: () => Promise<T | ToolPayloadWithContent<T>>
): Promise<ToolExecutionResult> {
  try {
    const result = await operation();
    if (
      result !== null &&
      typeof result === 'object' &&
      '__isToolPayloadWithContent' in result &&
      (result as ToolPayloadWithContent<T>).__isToolPayloadWithContent === true
    ) {
      const wrapped = result as ToolPayloadWithContent<T>;
      return toToolSuccess(wrapped.data, wrapped.extraContent);
    }
    return toToolSuccess(result);
  } catch (error) {
    return toToolError(error);
  }
}

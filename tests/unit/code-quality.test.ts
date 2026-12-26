import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  LokalnieApiError,
  LokalnieAuthError,
  LokalnieError,
  LokalnieWafError,
} from '../../src/http/errors.js';
import { toToolError } from '../../src/tools/response.js';
import { stripHtml } from '../../src/utils/formatters.js';
import { logger } from '../../src/utils/logger.js';
import { LruCache } from '../../src/utils/lru-cache.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function collectFiles(dir: string, extension: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(fullPath, extension)));
    } else if (entry.isFile() && entry.name.endsWith(extension)) {
      files.push(fullPath);
    }
  }
  return files;
}

const VAR_JUSTIFICATION_PATTERN = /\bvar-ok:\s*\S+/i;

function isAmbientDeclaration(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  if (sourceFile.isDeclarationFile) {
    return true;
  }
  let current: ts.Node | undefined = node;
  while (current) {
    if ((current.flags & ts.NodeFlags.GlobalAugmentation) !== 0) {
      return true;
    }
    if (ts.canHaveModifiers(current)) {
      const modifiers = ts.getModifiers(current);
      if (modifiers?.some((mod) => mod.kind === ts.SyntaxKind.DeclareKeyword)) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
}

function hasVarJustificationComment(
  node: ts.Node,
  content: string,
  sourceFile: ts.SourceFile
): boolean {
  const target = node.parent && ts.isVariableStatement(node.parent) ? node.parent : node;
  const ranges = ts.getLeadingCommentRanges(content, target.getFullStart());
  if (!ranges) {
    return false;
  }
  return ranges.some((range) =>
    VAR_JUSTIFICATION_PATTERN.test(sourceFile.text.slice(range.pos, range.end))
  );
}

function analyzeVarDeclarations(
  content: string,
  fileName: string,
  scriptKind: ts.ScriptKind
): { unjustified: Array<{ line: number; text: string }>; justifiedRuntimeCount: number } {
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, scriptKind);
  const unjustified: Array<{ line: number; text: string }> = [];
  let justifiedRuntimeCount = 0;

  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclarationList(node) &&
      (node.flags & ts.NodeFlags.Const) === 0 &&
      (node.flags & ts.NodeFlags.Let) === 0 &&
      !isAmbientDeclaration(node, sourceFile)
    ) {
      if (hasVarJustificationComment(node, content, sourceFile)) {
        justifiedRuntimeCount++;
      } else {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        unjustified.push({
          line: line + 1,
          text: node.getText(sourceFile),
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { unjustified, justifiedRuntimeCount };
}

describe('Code Quality, LruCache & Edge-Case Guards', () => {
  describe('Modern const/let Policy Verification', () => {
    it('enforces const/let across all src/**/*.ts while permitting ambient/justified cases', async () => {
      const srcFiles = await collectFiles(path.join(ROOT_DIR, 'src'), '.ts');
      expect(srcFiles.length).toBeGreaterThanOrEqual(10);

      for (const file of srcFiles) {
        const content = await fs.readFile(file, 'utf-8');
        const { unjustified } = analyzeVarDeclarations(content, file, ts.ScriptKind.TS);
        expect(unjustified, `Unjustified "var" declaration in ${file}`).toEqual([]);
      }

      expect(
        analyzeVarDeclarations('var legacy = 1;', 'bad.ts', ts.ScriptKind.TS).unjustified
      ).toHaveLength(1);
      expect(
        analyzeVarDeclarations('declare global { var __cache: unknown; }', 'ambient.ts', ts.ScriptKind.TS)
      ).toEqual({ unjustified: [], justifiedRuntimeCount: 0 });
      expect(
        analyzeVarDeclarations(
          '// var-ok: intentional hoisting\nvar scoped = 1;',
          'ok.ts',
          ts.ScriptKind.TS
        )
      ).toEqual({ unjustified: [], justifiedRuntimeCount: 1 });
    });
  });

  describe('LruCache', () => {
    it('throws RangeError if maxEntries < 1 or non-integer and evicts LRU entries cleanly', () => {
      expect(() => new LruCache(0)).toThrow(RangeError);
      expect(() => new LruCache(Number.NaN)).toThrow(RangeError);
      expect(() => new LruCache(1.5)).toThrow(RangeError);
      const cache = new LruCache<string, number>(2);
      cache.set('a', 1);
      cache.set('b', 2);
      expect(cache.get('a')).toBe(1);
      cache.set('c', 3);
      expect(cache.has('b')).toBe(false);
      expect(cache.get('a')).toBe(1);
      expect(cache.get('c')).toBe(3);
    });

    it('expires entries at exact TTL boundary (>=) and drops <= 0ms TTLs without evicting', () => {
      vi.useFakeTimers();
      try {
        const cache = new LruCache<string, string>(2, 1000);
        cache.set('a', '1');
        cache.set('b', '2');

        cache.set('c', '3', 0);
        cache.set('d', '4', -10);
        cache.set('e', '5', Number.NaN);
        expect(cache.size).toBe(2);
        expect(cache.has('a')).toBe(true);
        expect(cache.has('c')).toBe(false);

        cache.set('b', 'updated', 0);
        expect(cache.has('b')).toBe(false);
        expect(cache.size).toBe(1);

        vi.advanceTimersByTime(1000);
        expect(cache.has('a')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Errors, Logger & Engine Consistency', () => {
    it('serializes LokalnieError subclasses and truncates long responseBody payloads', () => {
      const baseErr = new LokalnieError('Base error');
      expect(baseErr.toJSON()).toEqual({
        error: true,
        name: 'LokalnieError',
        code: 'LOKALNIE_ERROR',
        message: 'Base error',
      });

      const longBody = 'x'.repeat(1500);
      const apiErr = new LokalnieApiError(
        'Upstream failure',
        502,
        'https://allegrolokalnie.pl/api/offers/biddings/1',
        longBody
      );
      const json = apiErr.toJSON();
      expect(json.code).toBe('LOKALNIE_API_ERROR');
      expect((json.responseBody as string).length).toBeLessThan(1020);
      expect((json.responseBody as string).endsWith('...[truncated]')).toBe(true);

      const authErr = new LokalnieAuthError('Session expired');
      expect(authErr.code).toBe('LOKALNIE_AUTH_ERROR');

      const wafErr = new LokalnieWafError('https://allegrolokalnie.pl/oferty', 429, 'Captcha', 300_000);
      expect(wafErr.toJSON()).toMatchObject({
        code: 'LOKALNIE_WAF_BLOCKED',
        statusCode: 429,
        retryAfterMs: 300_000,
      });
      expect(wafErr.toJSON().source).toBeUndefined();
      expect(wafErr.toJSON().marker).toBeUndefined();

      const richWafErr = new LokalnieWafError(
        'https://user:s3cr3t@allegrolokalnie.pl/oferty?_ui_key=SFMyNTY.secret.url',
        429,
        'Blocked with Cookie: _ui_key=SFMyNTY.secret.detail',
        45_000,
        {
          source: 'upstream',
          marker: 'allegrocaptcha',
          retryAfterSource: 'header',
          upstreamRetryAfter: `45 _ui_key=SFMyNTY.secret.hdr ${'x'.repeat(200)}`,
          usedSessionCookies: true,
          strikeCount: 2,
        }
      );
      const richWafJson = richWafErr.toJSON();
      expect(richWafJson).toMatchObject({
        code: 'LOKALNIE_WAF_BLOCKED',
        statusCode: 429,
        retryAfterMs: 45_000,
        source: 'upstream',
        marker: 'allegrocaptcha',
        retryAfterSource: 'header',
        usedSessionCookies: true,
        strikeCount: 2,
      });
      expect((richWafJson.upstreamRetryAfter as string).length).toBeLessThanOrEqual(128);
      expect(JSON.stringify(richWafJson)).not.toContain('s3cr3t');
      expect(JSON.stringify(richWafJson)).not.toContain('secret.url');
      expect(JSON.stringify(richWafJson)).not.toContain('secret.detail');
      expect(JSON.stringify(richWafJson)).not.toContain('secret.hdr');

      const toolResult = toToolError(wafErr);
      expect(toolResult.isError).toBe(true);
      expect(JSON.parse(toolResult.content[0].text)).toMatchObject({
        code: 'LOKALNIE_WAF_BLOCKED',
        retryAfterMs: 300_000,
      });
    });

    it('handles circular logger metadata and redacts session cookies on stderr', () => {
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const prevLevel = process.env.LOKALNIE_LOG_LEVEL;
      process.env.LOKALNIE_LOG_LEVEL = 'debug';
      try {
        const circular: Record<string, unknown> = { cookie: '_ui_key=SFMyNTY.abc.xyz' };
        circular.self = circular;
        expect(() => logger.debug('Auth debug', circular)).not.toThrow();
        logger.info('Proxy http://u:secretpass@127.0.0.1:8080 _ui_key=SFMyNTY.token.sig');
        const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
        expect(logged).not.toContain('secretpass');
        expect(logged).not.toContain('token.sig');
      } finally {
        stderrSpy.mockRestore();
        process.env.LOKALNIE_LOG_LEVEL = prevLevel;
      }
    });

    it('handles out-of-range numeric HTML entities in stripHtml safely', () => {
      expect(stripHtml('<p>Valid &#65; &#999999999; &#55296;</p>')).toBe(
        'Valid A &#999999999; &#55296;'
      );
    });

    it('pins Node >= 24.0.0 in package.json, Dockerfile, CI workflow, and docs', async () => {
      const pkg = JSON.parse(await fs.readFile(path.join(ROOT_DIR, 'package.json'), 'utf-8')) as {
        version?: string;
        engines?: { node?: string };
      };
      expect(pkg.engines?.node).toBe('>=24.0.0');

      const versionTs = await fs.readFile(path.join(ROOT_DIR, 'src', 'version.ts'), 'utf-8');
      expect(versionTs).toContain("package.json");

      const dockerfile = await fs.readFile(path.join(ROOT_DIR, 'Dockerfile'), 'utf-8');
      expect(dockerfile).toContain('FROM node:24-alpine');

      const ciYml = await fs.readFile(
        path.join(ROOT_DIR, '.github', 'workflows', 'ci.yml'),
        'utf-8'
      );
      expect(ciYml).toContain('24.x');
      expect(ciYml).toContain('npm pack --dry-run');

      const readme = await fs.readFile(path.join(ROOT_DIR, 'README.md'), 'utf-8');
      expect(readme).toContain('24.0.0');
      expect(readme).toContain('basic');
      expect(readme).toContain('full');
    });

    it('enforces zero unjustified var declarations in compiled dist/index.js when built', async () => {
      const distPath = path.join(ROOT_DIR, 'dist', 'index.js');
      let distContent: string;
      try {
        distContent = await fs.readFile(distPath, 'utf-8');
      } catch {
        return; // dist/ not built yet
      }
      const { unjustified } = analyzeVarDeclarations(distContent, 'dist/index.js', ts.ScriptKind.JS);
      expect(unjustified).toEqual([]);
    });

    it('maintains a strictly acyclic dependency graph for leaf modules (version & config/*)', async () => {
      const leafFiles = [
        path.join(ROOT_DIR, 'src', 'version.ts'),
        ...(await collectFiles(path.join(ROOT_DIR, 'src', 'config'), '.ts')),
      ];
      for (const file of leafFiles) {
        const content = await fs.readFile(file, 'utf-8');
        expect(content).not.toMatch(
          /from\s+['"]\.\.\/(?:server|tools|adapters|features|auth|parsers|http\/(?:client|cookie-jar))/
        );
      }
    });
  });
});

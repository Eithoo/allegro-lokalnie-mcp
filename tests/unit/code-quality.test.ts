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
import { modernizeBundledEsmOutput } from '../../tsup.config.js';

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

      const unexpectedErrResult = toToolError(
        new Error(
          'Unexpected failure via http://user:proxySecret99@127.0.0.1:8080/cb?code=oauthSecret123 ' +
            'with _ui_key=sessionCookieVal SFMyNTY.sessionPayload.sig Authorization: Bearer eyJabcd.eyJefgh.ijkl ' +
            'X-CSRF-Token: csrfSecretValue'
        )
      );
      expect(unexpectedErrResult.isError).toBe(true);
      const unexpectedPayload = JSON.parse(unexpectedErrResult.content[0].text) as {
        code: string;
        message: string;
      };
      expect(unexpectedPayload.code).toBe('UNKNOWN_ERROR');
      expect(unexpectedPayload.message).not.toContain('proxySecret99');
      expect(unexpectedPayload.message).not.toContain('oauthSecret123');
      expect(unexpectedPayload.message).not.toContain('sessionCookieVal');
      expect(unexpectedPayload.message).not.toContain('sessionPayload');
      expect(unexpectedPayload.message).not.toContain('eyJabcd');
      expect(unexpectedPayload.message).not.toContain('csrfSecretValue');
      expect(unexpectedPayload.message).toContain('http://user:***@127.0.0.1:8080/cb?code=***');
      expect(unexpectedPayload.message).toContain('_ui_key=***');
      expect(unexpectedPayload.message).toContain('SFMyNTY.***');
      expect(unexpectedPayload.message).toContain('Authorization: ***');
      expect(unexpectedPayload.message).toContain('X-CSRF-Token: ***');
    });

    it('handles circular logger metadata, strips ANSI & control chars, and redacts secrets on stderr', () => {
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const prevLevel = process.env.LOKALNIE_LOG_LEVEL;
      process.env.LOKALNIE_LOG_LEVEL = 'debug';
      try {
        const circular: Record<string, unknown> = { cookie: '_ui_key=SFMyNTY.abc.xyz' };
        circular.self = circular;
        expect(() => logger.debug('Auth debug', circular)).not.toThrow();
        logger.info('Proxy http://u:secretpass@127.0.0.1:8080 _ui_key=SFMyNTY.token.sig');
        logger.warn(
          '\u001b[31mCookie: _ui_key=secretCookieVal\r\nFAKE_LOG_LINE\u001b]0;spoofTitle\u0007\u001bM\tAuthorization: Bearer secretBearerTok\u007f',
          { nested: 'line1\nline2\u001b[32m X-CSRF-Token: metaCsrfSecret' }
        );
        const lines = stderrSpy.mock.calls.map((c) => String(c[0]));
        const logged = lines.join('');
        expect(logged).not.toContain('secretpass');
        expect(logged).not.toContain('token.sig');
        expect(logged).not.toContain('secretCookieVal');
        expect(logged).not.toContain('secretBearerTok');
        expect(logged).not.toContain('metaCsrfSecret');
        expect(logged).not.toContain('spoofTitle');
        expect(logged).not.toMatch(/\u001b/);
        expect(logged).not.toMatch(/[\r\t\u0000-\u0008\u000b-\u001f\u007f]/);

        // Every writeStderr call emits strictly one newline-terminated line
        for (const call of lines) {
          expect(call.endsWith('\n')).toBe(true);
          expect(call.slice(0, -1)).not.toContain('\n');
        }
        expect(logged).toContain('FAKE_LOG_LINE');
        expect(logged).toContain('Cookie: ***');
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

    it('maintains a strictly acyclic dependency graph for leaf modules (version, redact & config/*)', async () => {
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

      const redactPath = path.join(ROOT_DIR, 'src', 'utils', 'redact.ts');
      const redactContent = await fs.readFile(redactPath, 'utf-8');
      const redactAst = ts.createSourceFile(
        redactPath,
        redactContent,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS
      );
      const importSpecifiers: string[] = [];
      const visit = (node: ts.Node): void => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          importSpecifiers.push(node.moduleSpecifier.text);
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
          node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          importSpecifiers.push(node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
      };
      visit(redactAst);
      expect(importSpecifiers.filter((spec) => spec.startsWith('.'))).toEqual([]);
    });
  });

  describe('modernizeBundledEsmOutput', () => {
    it('restores class, class extends, and export class declarations while keeping reassigned classes as let', () => {
      const input = [
        'var Foo = class {',
        '  greet() { return "hi"; }',
        '};',
        'var Bar = class extends Foo {',
        '  greet() { return super.greet(); }',
        '};',
        'export var Baz = class {};',
        'var ReassignedClass = class {};',
        'ReassignedClass = class {};',
      ].join('\n');

      const output = modernizeBundledEsmOutput(input);
      expect(output).toBe(
        [
          'class Foo {',
          '  greet() { return "hi"; }',
          '}',
          'class Bar extends Foo {',
          '  greet() { return super.greet(); }',
          '}',
          'export class Baz {}',
          'let ReassignedClass = class {};',
          'ReassignedClass = class {};',
        ].join('\n')
      );
    });

    it('distinguishes reassigned let (=, +=, ++, destructuring, for-of), uninitialized let, and immutable const', () => {
      const input = [
        'var immutable = 42;',
        'var uninitialized;',
        'var assigned = 1;',
        'assigned = 2;',
        'var compound = 10;',
        'compound += 5;',
        'var incremented = 0;',
        'incremented++;',
        'var destructured = 0;',
        '[destructured] = [7];',
        'var loopItem;',
        'for (loopItem of [1, 2]) {}',
      ].join('\n');

      const output = modernizeBundledEsmOutput(input);
      expect(output).toBe(
        [
          'const immutable = 42;',
          'let uninitialized;',
          'let assigned = 1;',
          'assigned = 2;',
          'let compound = 10;',
          'compound += 5;',
          'let incremented = 0;',
          'incremented++;',
          'let destructured = 0;',
          '[destructured] = [7];',
          'let loopItem;',
          'for (loopItem of [1, 2]) {}',
        ].join('\n')
      );
    });

    it('lowers or removes supported duplicate top-level var declarations and throws on unsupported mixed forms', () => {
      const input = [
        'var x = 1;',
        'var x = 2;',
        'var y = 10;',
        'var y;',
      ].join('\n');

      expect(modernizeBundledEsmOutput(input)).toBe(
        [
          'let x = 1;',
          'x = 2;',
          'let y = 10;',
          '',
        ].join('\n')
      );

      expect(() => modernizeBundledEsmOutput('var a = 1, b = 2;\nvar a = 3, c = 4;')).toThrow(
        /mixed top-level var redeclaration/i
      );
      expect(() => modernizeBundledEsmOutput('var a = 1, b = 2;\nvar a = 3, b = 4;')).toThrow(
        /unsupported top-level var redeclaration/i
      );
      expect(() => modernizeBundledEsmOutput('var a = 1;\nexport var a = 2;')).toThrow(
        /unsupported top-level var redeclaration/i
      );
    });

    it('preserves template literals, strings, comments, and shebang containing var untouched', () => {
      const input = [
        '#!/usr/bin/env node',
        '// var x = 1; in line comment',
        '/* var x = 1; in block comment */',
        'var str = "var x = 1;";',
        'var tpl = `prefix ${"ok"} var x = 1;`;',
      ].join('\n');

      const output = modernizeBundledEsmOutput(input);
      expect(output).toBe(
        [
          '#!/usr/bin/env node',
          '// var x = 1; in line comment',
          '/* var x = 1; in block comment */',
          'const str = "var x = 1;";',
          'const tpl = `prefix ${"ok"} var x = 1;`;',
        ].join('\n')
      );
    });

    it('handles object destructuring assignments, ObjectBindingPattern aliases/defaults, nested function vars, class semicolons, and exports with var redeclarations', () => {
      const input = [
        'var a = 1;',
        '({ a } = { a: 2 });',
        'var propKey = 0;',
        'var { propKey: alias = 1 } = src;',
        'alias = 2;',
        'var { otherKey: constAlias = 1 } = src;',
        'function nestedScope() {',
        '  var localVar = 1;',
        '  for (var i = 0; i < 1; i++) {}',
        '  return localVar;',
        '}',
        'var SameLineClass = class {};var afterClass = 1;',
        'var NextLineArrayClass = class {};',
        '[1, 2].map((n) => n);',
        'var dup = 1;',
        'var dup = 2;',
        'export { dup };',
        'export default dup;',
        'export var expDup = 10;',
        'var expDup = 20;',
        'var nul = null; nul ??= 1;',
      ].join('\n');

      const output = modernizeBundledEsmOutput(input);
      expect(output).toBe(
        [
          'let a = 1;',
          '({ a } = { a: 2 });',
          'const propKey = 0;',
          'let { propKey: alias = 1 } = src;',
          'alias = 2;',
          'const { otherKey: constAlias = 1 } = src;',
          'function nestedScope() {',
          '  var localVar = 1;',
          '  for (var i = 0; i < 1; i++) {}',
          '  return localVar;',
          '}',
          'class SameLineClass {}const afterClass = 1;',
          'class NextLineArrayClass {}',
          '[1, 2].map((n) => n);',
          'let dup = 1;',
          'dup = 2;',
          'export { dup };',
          'export default dup;',
          'export let expDup = 10;',
          'expDup = 20;',
          'let nul = null; nul ??= 1;',
        ].join('\n')
      );

      // Output must parse cleanly as ES2022 module with zero syntax diagnostics
      const sf = ts.createSourceFile('bundle.mjs', output, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
      expect((sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics ?? []).toEqual([]);
    });
  });
});

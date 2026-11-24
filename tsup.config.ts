import { defineConfig } from 'tsup';

/**
 * Esbuild lowers top-level `const` and `class` declarations in bundled modules to `var`
 * to accommodate circular module hoisting. Because `allegro-lokalnie-mcp` maintains a strict
 * acyclic dependency graph, this transform restores idiomatic ES2022 `class` and `const`
 * declarations in `dist/index.js` so the bundled output contains zero `var` keywords.
 */
function modernizeBundledEsmOutput(code: string): string {
  const lines = code.split(/\r?\n/);
  let insideClassDeclaration = false;

  const transformed = lines.map((line) => {
    const classExtendsMatch = line.match(
      /^var ([A-Za-z_$][A-Za-z0-9_$]*) = class extends ([A-Za-z0-9_$.]+) \{$/
    );
    if (classExtendsMatch) {
      insideClassDeclaration = true;
      return `class ${classExtendsMatch[1]} extends ${classExtendsMatch[2]} {`;
    }

    const classPlainMatch = line.match(/^var ([A-Za-z_$][A-Za-z0-9_$]*) = class \{$/);
    if (classPlainMatch) {
      insideClassDeclaration = true;
      return `class ${classPlainMatch[1]} {`;
    }

    if (insideClassDeclaration && line === '};') {
      insideClassDeclaration = false;
      return '}';
    }

    const topLevelVarMatch = line.match(/^var ([A-Za-z_$][A-Za-z0-9_$]*) = /);
    if (topLevelVarMatch) {
      return `const ${topLevelVarMatch[1]} = ${line.slice(topLevelVarMatch[0].length)}`;
    }

    return line;
  });

  return transformed.join('\n');
}

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'es2022',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  dts: true,
  splitting: false,
  shims: false,
  banner: {
    js: '#!/usr/bin/env node',
  },
  onSuccess: async () => {
    try {
      const fs = await import('node:fs');
      fs.chmodSync('dist/index.js', 0o755);
    } catch {
      // Ignored on non-POSIX platforms (e.g., Windows)
    }
  },
  plugins: [
    {
      name: 'modernize-es2022-declarations',
      renderChunk(code) {
        return {
          code: modernizeBundledEsmOutput(code),
          map: null,
        };
      },
    },
  ],
});

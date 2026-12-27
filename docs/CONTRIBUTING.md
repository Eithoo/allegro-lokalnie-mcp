# Contributing Guidelines

## Development Setup

```bash
npm install
npm run typecheck
npm run build
npm test
```

On Windows PowerShell, invoke commands with `npm.cmd` and `npx.cmd`.

## Coding Standards

- **Node.js `>=24.0.0`** ESM with TypeScript strict mode (`tsc --noEmit`).
- **Modern Declarations Only:** Use `const` / `let` across `src/**/*.ts`; runtime `var` declarations are prohibited without an explicit `// var-ok: <reason>` justification (enforced by AST tests in `tests/unit/code-quality.test.ts` on both `src/` and compiled `dist/index.js`).
- **Acyclic Dependency Graph:** Keep `src/version.ts`, `src/config/*`, and `src/http/errors.ts` leaf-level without importing adapters, services, tools, or `server.ts`.
- **Fixture-Backed `node-html-parser` Parsers:** Update sanitized HTML/JSON fixtures under `tests/fixtures/` when upstream DOM structures evolve; never commit PII, real session cookies, or unredacted captures.
- **No Unsolicited Live Writes:** Never send unsolicited messages or live bids against random real seller listings during testing.

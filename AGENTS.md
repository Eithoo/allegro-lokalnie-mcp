# Agent Instructions for `allegro-lokalnie-mcp`

Repository guidelines for AI coding agents. Architecture and project specifications live in [docs/PROJECT.md](docs/PROJECT.md) and [docs/PROJECT_SPEC_AND_PLAN.md](docs/PROJECT_SPEC_AND_PLAN.md).

## Repository & Docs Organization

- Keep project markdown documentation under `docs/` (and local/internal notes under gitignored `docs/private/`). Keep the repository root clean (`README.md`, `AGENTS.md`, `LICENSE`, `Dockerfile`, `server.json`, and build/project configs only).
- Do not change the locked v1 **20 `full` / 4 `basic`** MCP tool surface without explicit approval.
- Never place private notes, raw account captures, or credentials in tracked files; `npm pack --dry-run` must only include the public allowlist in `package.json`.

## Development & Verification Workflow (`/teamwork`)

- **Model tiering:** Reserve stronger reasoning models for architecture, milestone planning, tricky design trade-offs, and final review gates; delegate routine implementation, exploration, fixture capture, and test authoring to faster/higher-limit subagent models.
- **Continuous verification:** Always run an independent verification/audit subagent after every meaningful change (following the Explorer -> Architect -> Implementer -> Auditor/Challenger -> Reviewer loop).
- **Golden paths over shortcuts:** Parse Phoenix SSR HTML using `node-html-parser` against PII-sanitized real HTML fixtures in `tests/fixtures/` — never brittle regex HTML scrapers.
- **Safe write-testing rule:** Never send unsolicited test messages or live bids to random sellers. Any live write test must be proposed first and executed only after explicit user approval.

## Coding & Verification Standards

- **Node.js `>=24.0.0`** and **modern `const`/`let` declarations**: prefer `const` by default and `let` for reassigned bindings. Reserve `var` strictly for ambient `declare global { var ... }` declarations or explicit `// var-ok: <reason>` cases (enforced via TypeScript AST checks in `tests/unit/code-quality.test.ts`).
- **Strictly acyclic dependency graph:** Keep `src/version.ts` and `src/config/*` leaf-level with zero imports from `server.ts`, tools, adapters, or services.
- **Stdio transport hygiene:** `stdout` is reserved exclusively for JSON-RPC frames; log via `logger` (`stderr`) and always redact cookies, session tokens, CSRF tokens, and proxy passwords.
- **Domain & bidding safety:** Validate `allegrolokalnie.pl` HTTPS URLs upfront, never treat raw `_ui_key` cookie existence as authenticated without `current_user.id` / `/konto/*` verification, use integer grosze math (`<= 2` decimal places) and `minimalOverbidCents = 100` for bids, and use `foldDiacritics()` with Unicode word-boundary guards for keyword filtering.
- On Windows PowerShell, invoke scripts via `npm.cmd` / `npx.cmd`.
- Before finishing any milestone or PR, run `npm.cmd run typecheck`, `npm.cmd run build`, `npm.cmd test`, and `npm.cmd pack --dry-run`, confirming zero unjustified `var` declarations.

## Release & MCP Registry Workflow

- **Version & manifest parity:** Every version bump must keep `package.json` (`version`, `mcpName`), `package-lock.json` (`version`), `server.json` (`version`, `npm` package `version`, `oci` image tag `:X.Y.Z`), and the annotated Git release tag `vX.Y.Z` in lockstep (enforced by `tests/unit/release-manifest.test.ts` and `.github/workflows/release.yml`).
- **Packaging & OCI invariants:** Keep `package.json` `bin` normalized without a leading `./` (`"dist/index.js"`), keep `server.json` excluded from `package.json` `files`, keep `server.json` `description <= 100` characters, and preserve the `org.opencontainers.image.source` and `io.modelcontextprotocol.server.name` labels in `Dockerfile`.
- **Tokenless OIDC publishing:** Pushing an annotated `v*.*.*` tag from synced `main` triggers `.github/workflows/release.yml` across **npm** (tokenless Trusted Publishing OIDC + `--provenance`; do not re-add long-lived `NPM_TOKEN` secrets), **GHCR**, the **Official MCP Registry** (GitHub OIDC with cosign-verified `mcp-publisher`), and **GitHub Releases** (`.tgz` asset). When changing release workflow or manifest logic, run `Release & Distribution` via `workflow_dispatch` with `dry_run: true` before tagging.

## Git & Pull Request Workflow

- Run `git fetch --all --prune` before auditing repository state, checking branch status, or creating topic branches.
- Isolate features, refactors, and multi-file bugfixes onto dedicated topic branches (`feat/...`, `fix/...`, `release/...`) with one PR per topic; bundle related docs on the same branch.
- Never merge a PR or delete its branch until all CI checks (`Node 24.x`, `Node 26.x`, Docker Alpine smoke test) and reviewer threads pass.
- On Windows PowerShell, pass PR/issue/commit markdown bodies containing backticks via single-quoted here-strings (`@'...'@`) + `--body-file` / `-F`.

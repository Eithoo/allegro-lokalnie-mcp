/**
 * @fileoverview Validates release & Official MCP Registry manifest parity across
 * `package.json`, `server.json`, and `Dockerfile`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface ServerJsonManifest {
  $schema: string;
  name: string;
  title?: string;
  description: string;
  version: string;
  websiteUrl?: string;
  repository?: {
    url: string;
    source: string;
  };
  packages?: Array<{
    registryType: string;
    registryBaseUrl?: string;
    identifier: string;
    version?: string;
    transport: {
      type: string;
    };
    environmentVariables?: Array<{
      name: string;
      description?: string;
      isRequired?: boolean;
      isSecret?: boolean;
    }>;
  }>;
}

describe('Release & MCP Registry Manifest Parity', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    mcpName?: string;
    bin?: Record<string, string>;
    files?: string[];
    publishConfig?: { access?: string };
  };
  const serverJson = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'server.json'), 'utf8')
  ) as ServerJsonManifest;
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const releaseYml = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
    'utf8'
  );

  it('uses the released 2025-12-11 Official MCP Registry schema and valid description bounds', () => {
    expect(serverJson.$schema).toBe(
      'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json'
    );
    expect(serverJson.description.length).toBeGreaterThan(0);
    expect(serverJson.description.length).toBeLessThanOrEqual(100);
    expect(serverJson.repository).toEqual({
      url: 'https://github.com/Eithoo/allegro-lokalnie-mcp',
      source: 'github',
    });
  });

  it('matches mcpName, package name, bin path, and version between package.json and server.json', () => {
    expect(pkg.mcpName).toBe('io.github.Eithoo/allegro-lokalnie-mcp');
    expect(pkg.publishConfig?.access).toBe('public');
    expect(pkg.bin?.['allegro-lokalnie-mcp']).toBe('dist/index.js');
    expect(serverJson.name).toBe(pkg.mcpName);
    expect(serverJson.version).toBe(pkg.version);

    const npmPackage = serverJson.packages?.find((p) => p.registryType === 'npm');
    expect(npmPackage).toBeDefined();
    expect(npmPackage?.registryBaseUrl).toBe('https://registry.npmjs.org');
    expect(npmPackage?.identifier).toBe(pkg.name);
    expect(npmPackage?.version).toBe(pkg.version);
    expect(npmPackage?.transport).toEqual({ type: 'stdio' });

    const ociPackage = serverJson.packages?.find((p) => p.registryType === 'oci');
    expect(ociPackage).toBeDefined();
    expect(ociPackage?.identifier).toBe(`ghcr.io/eithoo/${pkg.name}:${pkg.version}`);
    expect(ociPackage?.transport).toEqual({ type: 'stdio' });
  });

  it('includes the matching io.modelcontextprotocol.server.name OCI label in Dockerfile and omits HEALTHCHECK', () => {
    expect(dockerfile).toContain(
      `io.modelcontextprotocol.server.name="${pkg.mcpName}"`
    );
    expect(dockerfile).toContain(
      'org.opencontainers.image.source="https://github.com/Eithoo/allegro-lokalnie-mcp"'
    );
    expect(dockerfile).toContain('USER node');
    expect(dockerfile).not.toMatch(/\bHEALTHCHECK\b/);
  });

  it('allows only built dist/index.js and dist/index.d.ts in package.json files without sourcemaps', () => {
    expect(pkg.files).toContain('dist/index.js');
    expect(pkg.files).toContain('dist/index.d.ts');
    expect(pkg.files).not.toContain('dist');
    expect(pkg.files).not.toContain('dist/index.js.map');
    expect(pkg.files).not.toContain('server.json');
  });

  it('pins all workflow uses: steps to 40-hex commit SHAs and configures release publish-docker cleanly', () => {
    for (const [name, content] of [
      ['ci.yml', ciYml],
      ['release.yml', releaseYml],
    ] as const) {
      const usesMatches = [...content.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)].map(
        (m) => m[1]!
      );
      expect(usesMatches.length, `${name} should declare uses: steps`).toBeGreaterThan(0);
      for (const ref of usesMatches) {
        expect(ref, `${name} action "${ref}" must be pinned to a 40-hex SHA`).toMatch(
          /@[0-9a-f]{40}$/
        );
      }
    }

    const publishDockerMatch = releaseYml.match(
      /^\s{2}publish-docker:\r?\n([\s\S]*?)(?=^\s{2}[a-z0-9_-]+:|(?![\s\S]))/m
    );
    expect(publishDockerMatch).not.toBeNull();
    const publishDockerBlock = publishDockerMatch![1]!;
    expect(publishDockerBlock).toMatch(/^\s{4}needs:\s*\[verify,\s*publish-npm\]/m);
    expect(publishDockerBlock).toMatch(/^\s{4}if:\s*\$\{\{\s*!inputs\.dry_run\s*\}\}/m);
    expect(publishDockerBlock).toMatch(/docker\/setup-qemu-action@[0-9a-f]{40}/);
    expect(publishDockerBlock).toMatch(/^\s{10}platforms:\s*linux\/amd64,linux\/arm64\b/m);

    const publishMcpMatch = releaseYml.match(
      /^\s{2}publish-mcp-registry:\r?\n([\s\S]*?)(?=^\s{2}[a-z0-9_-]+:|(?![\s\S]))/m
    );
    expect(publishMcpMatch).not.toBeNull();
    expect(publishMcpMatch![1]).toMatch(/^\s{4}needs:\s*\[verify,\s*publish-npm,\s*publish-docker\]/m);
    expect(publishMcpMatch![1]).toMatch(
      /^\s{4}if:\s*\$\{\{\s*startsWith\(github\.ref,\s*'refs\/tags\/v'\)\s*&&\s*!inputs\.dry_run\s*\}\}/m
    );
  });
});

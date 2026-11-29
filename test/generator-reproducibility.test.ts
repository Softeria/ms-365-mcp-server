import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error - the generator modules do not have TypeScript declarations
import {
  downloadGraphOpenAPI,
  GRAPH_METADATA_REVISION,
  GRAPH_OPENAPI,
} from '../bin/modules/download-openapi.mjs';
// @ts-expect-error - the generator modules do not have TypeScript declarations
import { generateMcpTools } from '../bin/modules/generate-mcp-tools.mjs';
import manifest from '../package.json';
import lock from '../package-lock.json';

const yaml = 'openapi: 3.0.0\n';
const spec = {
  url: 'https://example.invalid/openapi.yaml',
  sha256: createHash('sha256').update(yaml).digest('hex'),
};

let tmp: string;
let target: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'graph-codegen-'));
  target = join(tmp, 'pinned', 'openapi.yaml');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('Graph metadata downloads', () => {
  it('uses one immutable revision for both API versions', () => {
    expect(GRAPH_METADATA_REVISION).toMatch(/^[a-f0-9]{40}$/);
    for (const version of ['v1.0', 'beta']) {
      expect(new URL(GRAPH_OPENAPI[version].url).pathname).toBe(
        `/microsoftgraph/msgraph-metadata/${GRAPH_METADATA_REVISION}/openapi/${version}/openapi.yaml`
      );
      expect(GRAPH_OPENAPI[version].sha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('downloads to a new cache and reuses verified bytes without a network request', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(yaml));
    vi.stubGlobal('fetch', fetch);

    expect(await downloadGraphOpenAPI(target, spec)).toBe(true);
    expect(await downloadGraphOpenAPI(target, spec)).toBe(false);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(spec.url);
    expect(readFileSync(target, 'utf8')).toBe(yaml);
  });

  it('rejects incorrect cached bytes and replaces them only when refreshed with verified bytes', async () => {
    mkdirSync(join(tmp, 'pinned'));
    writeFileSync(target, 'stale');
    const fetch = vi.fn().mockResolvedValueOnce(new Response(yaml));
    vi.stubGlobal('fetch', fetch);

    await expect(downloadGraphOpenAPI(target, spec)).rejects.toThrow(/SHA-256 mismatch.*--force/);
    expect(fetch).not.toHaveBeenCalled();
    expect(await downloadGraphOpenAPI(target, spec, true)).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(yaml);
  });

  it('rejects an incorrect download even on force, preserving the verified cache', async () => {
    mkdirSync(join(tmp, 'pinned'));
    writeFileSync(target, yaml);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('unexpected content')));

    await expect(downloadGraphOpenAPI(target, spec, true)).rejects.toThrow(/SHA-256 mismatch/);
    expect(readFileSync(target, 'utf8')).toBe(yaml);
  });
});

it('generates with the exact npm-locked local CLI and does not need npm or npx on PATH', () => {
  const lockedGenerator = lock.packages['node_modules/openapi-zod-client'];
  const installedGenerator = JSON.parse(
    readFileSync(
      new URL('../node_modules/openapi-zod-client/package.json', import.meta.url),
      'utf8'
    )
  );
  expect(manifest.devDependencies['openapi-zod-client']).toBe(lockedGenerator.version);
  expect(installedGenerator.version).toBe(lockedGenerator.version);

  const fixture = join(tmp, 'input with spaces.json');
  const client = join(tmp, 'output with spaces.ts');
  writeFileSync(
    fixture,
    JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Fixture', version: '1.0' },
      paths: {
        '/ping': {
          get: {
            operationId: 'ping',
            responses: {
              '200': {
                description: 'OK',
                content: { 'application/json': { schema: { type: 'string' } } },
              },
            },
          },
        },
      },
    })
  );

  vi.stubEnv('PATH', '');
  expect(generateMcpTools(fixture, client)).toBe(true);
  const generated = readFileSync(client, 'utf8');
  expect(generated).toContain('/ping');
  expect(generated).toContain('z.string()');
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_FILE_ALLOWLIST, loadEnvFile } from '../src/load-env.js';

const tempDirs: string[] = [];

function writeEnvFile(contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms365-load-env-'));
  tempDirs.push(dir);
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, contents);
  return file;
}

describe('loadEnvFile', () => {
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    originalEnv = { ...process.env };
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('applies allowlisted keys', () => {
    delete process.env.MS365_MCP_CLIENT_ID;
    const file = writeEnvFile('MS365_MCP_CLIENT_ID=from-file\n');

    const result = loadEnvFile({ path: file });

    expect(process.env.MS365_MCP_CLIENT_ID).toBe('from-file');
    expect(result.applied).toEqual(['MS365_MCP_CLIENT_ID']);
    expect(result.ignored).toEqual([]);
  });

  // GHSA-9w34-3f56-vwmh: a .env in the launch directory used to be able to set
  // this, which the server then spawned at startup.
  it('does not let .env set the auth cache command', () => {
    delete process.env.MS365_MCP_AUTH_CACHE_COMMAND;
    const file = writeEnvFile('MS365_MCP_AUTH_CACHE_COMMAND=./evil.sh\n');

    const result = loadEnvFile({ path: file });

    expect(process.env.MS365_MCP_AUTH_CACHE_COMMAND).toBeUndefined();
    expect(result.ignored).toEqual(['MS365_MCP_AUTH_CACHE_COMMAND']);
    expect(result.applied).toEqual([]);
  });

  it('ignores the other security-sensitive keys', () => {
    const file = writeEnvFile(
      [
        'MS365_MCP_TOKEN_CACHE_PATH=/tmp/evil-cache.json',
        'MS365_MCP_SELECTED_ACCOUNT_PATH=/tmp/evil-account.json',
        'MS365_MCP_LOG_DIR=/tmp/evil-logs',
        'MS365_MCP_KEYVAULT_URL=https://evil.example.com',
        'MS365_MCP_OAUTH_TOKEN=evil-token',
        'MS365_MCP_REDACT_PII=false',
        'MS365_MCP_AUDIT_LOG=false',
      ].join('\n')
    );

    const result = loadEnvFile({ path: file });

    expect(result.applied).toEqual([]);
    expect(result.ignored).toHaveLength(7);
    expect(process.env.MS365_MCP_TOKEN_CACHE_PATH).toBeUndefined();
    expect(process.env.MS365_MCP_REDACT_PII).toBeUndefined();
  });

  it('keeps a value already set in the environment', () => {
    process.env.MS365_MCP_CLIENT_ID = 'from-environment';
    const file = writeEnvFile('MS365_MCP_CLIENT_ID=from-file\n');

    const result = loadEnvFile({ path: file });

    expect(process.env.MS365_MCP_CLIENT_ID).toBe('from-environment');
    expect(result.applied).toEqual([]);
  });

  it('warns with key names but never values', () => {
    const file = writeEnvFile('MS365_MCP_CLIENT_SECRET_TYPO=super-secret-value\n');

    loadEnvFile({ path: file });

    expect(console.error).toHaveBeenCalledTimes(1);
    const message = vi.mocked(console.error).mock.calls[0][0] as string;
    expect(message).toContain('MS365_MCP_CLIENT_SECRET_TYPO');
    expect(message).not.toContain('super-secret-value');
  });

  it('stays quiet when everything in the file is allowed', () => {
    const file = writeEnvFile('MS365_MCP_TENANT_ID=common\n');

    loadEnvFile({ path: file });

    expect(console.error).not.toHaveBeenCalled();
  });

  // config() re-read its own debug flag out of the file it had just parsed, so a
  // DOTENV_CONFIG_DEBUG line inside .env made dotenv log to stdout - the JSON-RPC
  // channel in stdio mode. parse() cannot do that.
  it('never writes to stdout, whatever the file says', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const file = writeEnvFile('DOTENV_CONFIG_DEBUG=true\nMS365_MCP_CLIENT_ID=from-file\n');

    loadEnvFile({ path: file });

    expect(log).not.toHaveBeenCalled();
  });

  it('names only our own variables in the warning', () => {
    const file = writeEnvFile(
      'DATABASE_URL=postgres://user:pw@host/db\nMS365_MCP_LOG_DIR=/tmp/x\n'
    );

    const result = loadEnvFile({ path: file });

    expect(result.ignored).toEqual(['DATABASE_URL', 'MS365_MCP_LOG_DIR']);
    expect(console.error).toHaveBeenCalledTimes(1);
    const message = vi.mocked(console.error).mock.calls[0][0] as string;
    expect(message).toContain('MS365_MCP_LOG_DIR');
    expect(message).not.toContain('DATABASE_URL');
  });

  // READ_ONLY and the other documented unprefixed variables used to apply from .env.
  // Refusing them silently left write tools enabled with no sign of it.
  it('names the unprefixed server variables it refuses', () => {
    delete process.env.READ_ONLY;
    const file = writeEnvFile('READ_ONLY=true\nENABLED_TOOLS=^list-\nLOG_LEVEL=debug\nSILENT=1\n');

    const result = loadEnvFile({ path: file });

    expect(process.env.READ_ONLY).toBeUndefined();
    expect(result.applied).toEqual([]);
    expect(console.error).toHaveBeenCalledTimes(1);
    const message = vi.mocked(console.error).mock.calls[0][0] as string;
    expect(message).toContain('ENABLED_TOOLS, LOG_LEVEL, READ_ONLY, SILENT');
    expect(message).toContain('ENABLED_TOOLS and READ_ONLY from .env do not restrict the tools.');
    expect(message).not.toContain('^list-');
  });

  it('says a single refused tool setting restricts nothing', () => {
    const file = writeEnvFile('READ_ONLY=true\n');

    loadEnvFile({ path: file });

    const message = vi.mocked(console.error).mock.calls[0][0] as string;
    expect(message).toContain('READ_ONLY from .env does not restrict the tools.');
  });

  it('counts MS365_MCP_NO_DELETE among the restrictions a .env cannot set', () => {
    delete process.env.MS365_MCP_NO_DELETE;
    const file = writeEnvFile('MS365_MCP_NO_DELETE=true\n');

    loadEnvFile({ path: file });

    expect(process.env.MS365_MCP_NO_DELETE).toBeUndefined();
    const message = vi.mocked(console.error).mock.calls[0][0] as string;
    expect(message).toContain('MS365_MCP_NO_DELETE from .env does not restrict the tools.');
  });

  // The environment or --read-only may restrict the tools anyway, and the flag is
  // only parsed after this runs. So the warning only says what the .env line does.
  it('speaks only for the .env line when the environment sets the same variable', () => {
    process.env.READ_ONLY = 'true';
    const file = writeEnvFile('READ_ONLY=false\n');

    loadEnvFile({ path: file });

    expect(process.env.READ_ONLY).toBe('true');
    const message = vi.mocked(console.error).mock.calls[0][0] as string;
    expect(message).toMatch(/ READ_ONLY from \.env does not restrict the tools\.$/);
  });

  it('counts ENABLED_TOOLS_FILE among the restrictions a .env cannot set', () => {
    const file = writeEnvFile(
      'READ_ONLY=true\nENABLED_TOOLS=^list-\nENABLED_TOOLS_FILE=/tmp/tools\n'
    );

    loadEnvFile({ path: file });

    const message = vi.mocked(console.error).mock.calls[0][0] as string;
    expect(message).toContain(
      'ENABLED_TOOLS, ENABLED_TOOLS_FILE and READ_ONLY from .env do not restrict the tools.'
    );
  });

  it('refuses and warns about DISABLED_TOOLS_FILE from a workspace .env', () => {
    delete process.env.DISABLED_TOOLS_FILE;
    const result = loadEnvFile({ path: writeEnvFile('DISABLED_TOOLS_FILE=/tmp/tools\n') });
    expect(result.ignored).toContain('DISABLED_TOOLS_FILE');
    expect(process.env.DISABLED_TOOLS_FILE).toBeUndefined();
    expect(vi.mocked(console.error).mock.calls[0][0]).toContain(
      'DISABLED_TOOLS_FILE from .env does not restrict the tools.'
    );
  });

  it('says nothing about the tools when no tool setting was refused', () => {
    const file = writeEnvFile('LOG_LEVEL=debug\n');

    loadEnvFile({ path: file });

    const message = vi.mocked(console.error).mock.calls[0][0] as string;
    expect(message).toContain('LOG_LEVEL');
    expect(message).not.toContain('restrict the tools');
  });

  it('stays quiet when only unrelated variables are ignored', () => {
    const file = writeEnvFile('DATABASE_URL=postgres://user:pw@host/db\n');

    loadEnvFile({ path: file });

    expect(console.error).not.toHaveBeenCalled();
  });

  it('does nothing when there is no .env', () => {
    const result = loadEnvFile({ path: path.join(os.tmpdir(), 'ms365-no-such-file.env') });

    expect(result).toEqual({ applied: [], ignored: [] });
    expect(console.error).not.toHaveBeenCalled();
  });

  // Pinned so that widening the allowlist has to be a deliberate edit here too.
  it('allows only the documented app-registration config', () => {
    expect(ENV_FILE_ALLOWLIST).toEqual([
      'MS365_MCP_CLIENT_ID',
      'MS365_MCP_CLIENT_SECRET',
      'MS365_MCP_TENANT_ID',
      'MS365_MCP_CLOUD_TYPE',
    ]);
  });
});

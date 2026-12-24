import { afterEach, describe, expect, it, vi } from 'vitest';
import type AuthManager from '../src/auth.js';
import type { CommandOptions } from '../src/cli.js';
import { registerAuthTools } from '../src/auth-tools.js';
import { getCombinedPresetPattern, getToolsForPreset } from '../src/tool-categories.js';
import { applyToolExclusions } from '../src/lib/enabled-tools-file.js';
import MicrosoftGraphServer from '../src/server.js';

const graphToolMocks = vi.hoisted(() => ({
  registerDiscoveryTools: vi.fn(),
  registerGraphTools: vi.fn(),
}));

vi.mock('../src/graph-tools.js', () => graphToolMocks);

vi.mock('../src/logger.js', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  enableConsoleLogging: vi.fn(),
}));

const ALL = [
  'login',
  'logout',
  'verify-login',
  'list-accounts',
  'select-account',
  'remove-account',
];

function registeredNames(options?: { enabledTools?: string; readOnly?: boolean }): string[] {
  const names: string[] = [];
  const server = { registerTool: vi.fn((name: string) => names.push(name)) };
  registerAuthTools(server as never, {} as AuthManager, options);
  return names;
}

describe('registerAuthTools filtering', () => {
  it('registers every account tool by default', () => {
    expect(registeredNames()).toEqual(ALL);
    expect(getToolsForPreset('all')).toEqual(expect.arrayContaining(registeredNames()));
  });

  it('applies --enabled-tools like it does to every other tool', () => {
    expect(registeredNames({ enabledTools: '^(get-mail-message)$' })).toEqual([]);
    expect(registeredNames({ enabledTools: '^(verify-login|list-accounts)$' })).toEqual([
      'verify-login',
      'list-accounts',
    ]);
  });

  it('drops the account tools that change state under --read-only', () => {
    expect(registeredNames({ readOnly: true })).toEqual(['verify-login', 'list-accounts']);
  });

  it('applies exclusions to account tools as well as the inclusion filter', () => {
    expect(
      registeredNames({ enabledTools: applyToolExclusions('login|logout', '^login$') })
    ).toEqual(['logout', 'verify-login']);
  });

  it('gives every account tool a readOnlyHint, true only where --read-only keeps it', () => {
    const hints: Record<string, unknown> = {};
    const server = {
      registerTool: vi.fn((name: string, config: { annotations?: { readOnlyHint?: boolean } }) => {
        hints[name] = config.annotations?.readOnlyHint;
      }),
    };
    registerAuthTools(server as never, {} as AuthManager);
    expect(hints).toEqual({
      login: false,
      logout: false,
      'verify-login': true,
      'list-accounts': true,
      'select-account': false,
      'remove-account': false,
    });
  });

  it.each([['mail'], ['files'], ['teams-write'], ['mail,calendar']])(
    'keeps every account tool under --preset %s',
    (preset) => {
      const pattern = getCombinedPresetPattern(preset.split(','));
      expect(registeredNames({ enabledTools: pattern })).toEqual(ALL);
    }
  );

  it('ignores an invalid --enabled-tools pattern, as the Graph tools do', () => {
    expect(registeredNames({ enabledTools: '(' })).toEqual(ALL);
  });
});

describe('account tools with MS365_MCP_OAUTH_TOKEN', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function toolNames(options: CommandOptions = {}): string[] {
    const authManager = { isOAuthModeEnabled: () => true } as unknown as AuthManager;
    const server = new MicrosoftGraphServer(authManager, options);
    Object.assign(server, { graphClient: {}, version: 'test' });
    const mcp = (server as unknown as { createMcpServer: () => unknown }).createMcpServer() as {
      _registeredTools: Record<string, unknown>;
    };
    return Object.keys(mcp._registeredTools);
  }

  it('keep only the read-only ones when the token comes from the environment', () => {
    vi.stubEnv('MS365_MCP_OAUTH_TOKEN', 'dummy');
    expect(toolNames()).toEqual(['verify-login', 'list-accounts']);
  });

  it('are registered in stdio mode otherwise', () => {
    vi.stubEnv('MS365_MCP_OAUTH_TOKEN', undefined);
    expect(toolNames()).toEqual(ALL);
  });

  it.each([false, true])(
    'passes exclusions to auth and Graph registration (discovery=%s)',
    (discovery) => {
      vi.stubEnv('MS365_MCP_OAUTH_TOKEN', undefined);
      const enabledTools = applyToolExclusions(undefined, '^login$');
      expect(toolNames({ discovery, enabledTools })).not.toContain('login');
      const registration = discovery
        ? graphToolMocks.registerDiscoveryTools
        : graphToolMocks.registerGraphTools;
      expect(registration).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ enabledTools })
      );
    }
  );
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AuthManager from '../src/auth.js';
import type { CommandOptions } from '../src/cli.js';
import { createTokenCacheStorage } from '../src/token-cache-storage.js';

const { parseArgs, loadTokenCache, assertExpectedAccountAvailable, initialize, start } = vi.hoisted(
  () => ({
    parseArgs: vi.fn<() => CommandOptions>(),
    loadTokenCache: vi.fn<() => Promise<void>>(),
    assertExpectedAccountAvailable: vi.fn<() => Promise<void>>(),
    initialize: vi.fn<() => Promise<void>>(),
    start: vi.fn<() => Promise<void>>(),
  })
);

const proxy = { http: true, trustProxyAuth: true };
const expectedUsername = 'work@example.com';

// Startup tests never construct an MSAL client, including under --app-mode.
vi.mock('@azure/msal-node', () => ({
  ConfidentialClientApplication: vi.fn(),
  ManagedIdentityApplication: vi.fn(),
}));
vi.mock('../src/load-env.js', () => ({ loadEnvFile: vi.fn() }));
vi.mock('../src/cli.js', () => ({ parseArgs }));
vi.mock('../src/auth.js', () => ({
  default: {
    create: vi.fn(async (_scopes: string[], pin: { expectedUsername?: string }) => ({
      loadTokenCache,
      assertExpectedAccountAvailable,
      hasExpectedAccount: () => Boolean(pin.expectedUsername),
      isOAuthModeEnabled: () => process.env.MS365_MCP_OAUTH_TOKEN !== undefined,
    })),
  },
  resolveAuthScopes: () => [],
}));
vi.mock('../src/token-cache-storage.js', () => ({ createTokenCacheStorage: vi.fn() }));
vi.mock('../src/server.js', () => ({
  default: class {
    initialize = initialize;
    start = start;
  },
}));
vi.mock('../src/graph-tools.js', () => ({
  buildToolsRegistry: () => new Map([['mock-app-tool', {}]]),
}));
vi.mock('../src/logger.js', () => ({ default: { warn: vi.fn(), error: vi.fn() } }));

const crashEvents = ['unhandledRejection', 'uncaughtException'] as const;
const originalListeners = crashEvents.map((event) => process.rawListeners(event));

describe('local auth startup configuration', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    parseArgs.mockReturnValue({ ...proxy, expectedUsername });
    loadTokenCache.mockResolvedValue(undefined);
    assertExpectedAccountAvailable.mockResolvedValue(undefined);
    vi.stubEnv('MS365_MCP_OAUTH_TOKEN', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    // The CLI entry point installs process-level crash handlers on import.
    crashEvents.forEach((event, i) => {
      for (const listener of process.rawListeners(event)) {
        if (!originalListeners[i].includes(listener)) process.removeListener(event, listener);
      }
    });
  });

  it.each([
    ['stdio', {}],
    ['trusted proxy', proxy],
  ] as const)(
    '%s: loads the command cache and checks the pin before starting the server',
    async (_name, options) => {
      parseArgs.mockReturnValue({ ...options, expectedUsername });
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
      const storage = { description: 'command cache' } as Awaited<
        ReturnType<typeof createTokenCacheStorage>
      >;
      vi.mocked(createTokenCacheStorage).mockResolvedValueOnce(storage);

      await import('../src/index.js');
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());

      expect(createTokenCacheStorage).toHaveBeenCalledWith({
        allowCommandStorage: true,
        logProvider: true,
      });
      expect(AuthManager.create).toHaveBeenCalledWith(
        [],
        expect.objectContaining({ expectedUsername: 'work@example.com' }),
        expect.objectContaining({ storage })
      );
      expect(loadTokenCache).toHaveBeenCalledBefore(assertExpectedAccountAvailable);
      expect(assertExpectedAccountAvailable).toHaveBeenCalledBefore(initialize);
      expect(initialize).toHaveBeenCalledBefore(start);
      expect(stderr).not.toHaveBeenCalled();
    }
  );

  const modes: Array<[string, CommandOptions, string | undefined, boolean, string | null]> = [
    // mode, options, external token, load local storage, pin warning
    ['stdio BYOT', {}, 'test-token', true, 'MS365_MCP_OAUTH_TOKEN'],
    ['proxy BYOT', proxy, 'test-token', false, 'MS365_MCP_OAUTH_TOKEN'],
    ['bearer HTTP', { http: true }, undefined, false, '--http uses'],
    ['OBO', { http: true, obo: true }, undefined, false, '--obo exchanges'],
    ['HTTP auth tools', { http: true, enableAuthTools: true }, undefined, true, '--http uses'],
    ['app mode', { appMode: true }, undefined, false, null],
  ];

  it.each(modes)(
    '%s: starts without a local Graph preflight',
    async (_name, options, oauthToken, useLocalStorage, warning) => {
      parseArgs.mockReturnValue(options.appMode ? options : { ...options, expectedUsername });
      vi.stubEnv('MS365_MCP_OAUTH_TOKEN', oauthToken);
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

      await import('../src/index.js');
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());

      expect(createTokenCacheStorage).toHaveBeenCalledWith({
        allowCommandStorage: useLocalStorage,
        logProvider: useLocalStorage,
      });
      expect(loadTokenCache).toHaveBeenCalledTimes(Number(useLocalStorage));
      if (useLocalStorage) expect(loadTokenCache).toHaveBeenCalledBefore(initialize);
      expect(assertExpectedAccountAvailable).not.toHaveBeenCalled();
      if (warning) expect(stderr).toHaveBeenCalledWith(expect.stringContaining(warning));
    }
  );

  it.each([
    ['stdio', {}],
    ['trusted proxy', proxy],
  ] as const)(
    '%s: refuses an explicitly empty OAuth token before configuring auth',
    async (_name, options) => {
      parseArgs.mockReturnValue({ ...options, expectedUsername });
      vi.stubEnv('MS365_MCP_OAUTH_TOKEN', '');
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

      await import('../src/index.js');
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('MS365_MCP_OAUTH_TOKEN'));
      expect(createTokenCacheStorage).not.toHaveBeenCalled();
      expect(AuthManager.create).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    }
  );

  it('does not start the server when the configured account is unavailable', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    assertExpectedAccountAvailable.mockRejectedValueOnce(new Error('Expected account not found'));

    await import('../src/index.js');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(stderr).toHaveBeenCalledWith('Expected account not found');
    expect(initialize).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});

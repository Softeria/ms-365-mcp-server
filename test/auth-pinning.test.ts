import type { AccountInfo, Configuration } from '@azure/msal-node';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AuthManager, { type ExpectedAccountOptions } from '../src/auth.js';
import type { CommandOptions } from '../src/cli.js';
import {
  getExpectedAccountInertWarning,
  shouldAssertExpectedAccountAtStartup,
  shouldUseLocalAuthStorage,
} from '../src/startup-pinning.js';

vi.mock('../src/logger.js', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

const msalConfig: Configuration = {
  auth: {
    clientId: 'test-client',
    authority: 'https://login.microsoftonline.com/common',
  },
};

const personal = {
  username: 'Personal@Example.com',
  name: 'Personal User',
  homeAccountId: 'personal.home',
} as AccountInfo;

const work = {
  username: 'work@example.com',
  name: 'Work User',
  homeAccountId: 'work.home',
} as AccountInfo;

function createAuth(accounts: AccountInfo[], expectedAccount?: ExpectedAccountOptions) {
  const tokenCache = {
    getAllAccounts: vi.fn().mockResolvedValue(accounts),
    removeAccount: vi.fn().mockResolvedValue(undefined),
  };
  const msalApp = {
    getTokenCache: vi.fn(() => tokenCache),
    acquireTokenSilent: vi.fn().mockResolvedValue({
      accessToken: 'silent-token',
      expiresOn: new Date(Date.now() + 60_000),
    }),
    acquireTokenByDeviceCode: vi.fn(),
    acquireTokenInteractive: vi.fn(),
  };
  const auth = new AuthManager(msalConfig, ['User.Read'], expectedAccount);

  Object.assign(auth as unknown as Record<string, unknown>, {
    msalApp,
    saveSelectedAccount: vi.fn(),
  });

  return { auth, msalApp, tokenCache };
}

describe('strict expected account pinning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves expected usernames case-insensitively', async () => {
    const { auth } = createAuth([personal, work], {
      expectedUsername: ' personal@example.com ',
    });

    const account = await auth.getCurrentAccount();

    expect(account?.homeAccountId).toBe('personal.home');
  });

  it('matches expected homeAccountId exactly', async () => {
    const { auth } = createAuth([personal, work], {
      expectedHomeAccountId: 'work.home',
    });

    const account = await auth.getCurrentAccount();

    expect(account?.username).toBe('work@example.com');
  });

  it('fails fast when no cached account matches the pin', async () => {
    const { auth } = createAuth([personal], {
      expectedUsername: 'missing@example.com',
    });

    await expect(auth.assertExpectedAccountAvailable()).rejects.toThrow(
      /Expected Microsoft account/
    );
  });

  it('fails when username and homeAccountId pins resolve to different accounts', async () => {
    const { auth } = createAuth([personal, work], {
      expectedUsername: 'personal@example.com',
      expectedHomeAccountId: 'work.home',
    });

    await expect(auth.assertExpectedAccountAvailable()).rejects.toThrow(/pins conflict/);
  });

  it('uses the pinned account for silent token acquisition', async () => {
    const { auth, msalApp } = createAuth([personal, work], {
      expectedUsername: 'work@example.com',
    });

    await auth.getToken();

    expect(msalApp.acquireTokenSilent).toHaveBeenCalledWith(
      expect.objectContaining({
        account: work,
      })
    );
  });

  it('rejects explicit account overrides that do not match the pin', async () => {
    const { auth } = createAuth([personal, work], {
      expectedUsername: 'work@example.com',
    });

    await expect(auth.getTokenForAccount('personal@example.com')).rejects.toThrow(
      /does not match expected Microsoft account/
    );
  });

  it('rejects select-account values that do not match the pin', async () => {
    const { auth } = createAuth([personal, work], {
      expectedUsername: 'work@example.com',
    });

    await expect(auth.selectAccount('personal@example.com')).rejects.toThrow(
      /does not match expected Microsoft account/
    );
    expect(
      (auth as unknown as { saveSelectedAccount: ReturnType<typeof vi.fn> }).saveSelectedAccount
    ).not.toHaveBeenCalled();
  });

  it('does not persist a mismatched device-code login account', async () => {
    const { auth, msalApp, tokenCache } = createAuth([personal], {
      expectedUsername: 'work@example.com',
    });
    msalApp.acquireTokenByDeviceCode.mockResolvedValue({
      accessToken: 'bad-token',
      expiresOn: new Date(Date.now() + 60_000),
      account: personal,
      scopes: ['User.Read'],
    });

    await expect(auth.acquireTokenByDeviceCode()).rejects.toThrow(/does not match expected/);

    expect(tokenCache.removeAccount).toHaveBeenCalledWith(personal);
    expect(
      (auth as unknown as { saveSelectedAccount: ReturnType<typeof vi.fn> }).saveSelectedAccount
    ).not.toHaveBeenCalled();
    expect((auth as unknown as { accessToken: string | null }).accessToken).toBeNull();
  });

  it('reports an actionable error when a mismatched account cannot be removed', async () => {
    // The cache plugin persists the mismatched account during the acquire call; if removeAccount
    // then fails, the rejected account remains on disk, so the error must say so (not the plain
    // "Login was not persisted") and point the user at --logout (issue #545 hardening).
    const { auth, msalApp, tokenCache } = createAuth([personal], {
      expectedUsername: 'work@example.com',
    });
    msalApp.acquireTokenByDeviceCode.mockResolvedValue({
      accessToken: 'bad-token',
      expiresOn: new Date(Date.now() + 60_000),
      account: personal,
      scopes: ['User.Read'],
    });
    tokenCache.removeAccount.mockRejectedValue(new Error('keychain locked'));

    await expect(auth.acquireTokenByDeviceCode()).rejects.toThrow(
      /could not be removed from the token cache \(keychain locked\).*may remain persisted.*--logout/s
    );
    expect((auth as unknown as { accessToken: string | null }).accessToken).toBeNull();
  });

  it('rejects login responses that do not include an account', async () => {
    const { auth, msalApp, tokenCache } = createAuth([], {
      expectedUsername: 'work@example.com',
    });
    msalApp.acquireTokenByDeviceCode.mockResolvedValue({
      accessToken: 'bad-token',
      expiresOn: new Date(Date.now() + 60_000),
      account: null,
      scopes: ['User.Read'],
    });

    await expect(auth.acquireTokenByDeviceCode()).rejects.toThrow(/did not return an account/);

    expect(tokenCache.removeAccount).not.toHaveBeenCalled();
    expect((auth as unknown as { accessToken: string | null }).accessToken).toBeNull();
  });

  it('collapses effective multi-account mode when a pin is configured', async () => {
    const { auth } = createAuth([personal, work], {
      expectedUsername: 'work@example.com',
    });

    await expect(auth.isMultiAccount()).resolves.toBe(false);
  });

  it('leaves BYOT token mode inert for account pinning', async () => {
    const { auth, tokenCache } = createAuth([personal, work], {
      expectedUsername: 'work@example.com',
    });
    Object.assign(auth as unknown as Record<string, unknown>, {
      oauthToken: 'byot-token',
      isOAuthMode: true,
    });

    // Account switching is refused in OAuth/BYOT mode (discussion #467), and the
    // pinning logic stays inert: the MSAL cache is never consulted.
    await expect(auth.getTokenForAccount('personal@example.com')).rejects.toThrow(
      /Cannot switch to account 'personal@example.com'/
    );
    await expect(auth.getTokenForAccount()).resolves.toBe('byot-token');
    expect(tokenCache.getAllAccounts).not.toHaveBeenCalled();
  });
});

describe('expected account startup behavior', () => {
  const proxy = { http: true, trustProxyAuth: true };
  const cases: Array<[string, CommandOptions, boolean, boolean, boolean, string | null]> = [
    // mode, args, BYOT, use local storage, assert pin, inert warning
    ['stdio', {}, false, true, true, null],
    ['trusted proxy', proxy, false, true, true, null],
    ['direct Graph bearer', { http: true }, false, false, false, '--http uses'],
    ['OBO', { http: true, obo: true }, false, false, false, '--obo exchanges'],
    ['stdio BYOT', {}, true, true, false, 'MS365_MCP_OAUTH_TOKEN'],
    ['trusted proxy BYOT', proxy, true, false, false, 'MS365_MCP_OAUTH_TOKEN'],
    ['app mode', { appMode: true }, false, false, false, '--app-mode'],
    ['HTTP auth tools', { http: true, enableAuthTools: true }, false, true, false, '--http uses'],
    ['HTTP local login', { http: true, login: true }, false, true, false, '--http uses'],
    ['proxy local verify-login', { ...proxy, verifyLogin: true }, false, true, false, null],
    ['stdio local removal', { removeAccount: 'personal.home' }, false, true, false, null],
  ];

  it.each(cases)(
    '%s: selects storage and checks the pin according to effective auth',
    (_mode, args, byot, useStorage, assertPin, warningText) => {
      const auth = { hasExpectedAccount: () => true, isOAuthModeEnabled: () => byot };
      expect(shouldUseLocalAuthStorage(args, byot)).toBe(useStorage);
      expect(shouldAssertExpectedAccountAtStartup(args, auth)).toBe(assertPin);
      const warning = getExpectedAccountInertWarning(args, auth);
      if (warningText === null) {
        expect(warning).toBeNull();
      } else {
        expect(warning).toContain(warningText);
      }
    }
  );

  it('loads storage without asserting or warning when trusted proxy has no pin', () => {
    const auth = { hasExpectedAccount: () => false, isOAuthModeEnabled: () => false };
    expect(shouldUseLocalAuthStorage(proxy, false)).toBe(true);
    expect(shouldAssertExpectedAccountAtStartup(proxy, auth)).toBe(false);
    expect(getExpectedAccountInertWarning(proxy, auth)).toBeNull();
  });
});

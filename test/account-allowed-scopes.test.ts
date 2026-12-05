import type { AccountInfo, Configuration } from '@azure/msal-node';
import { describe, expect, it, vi } from 'vitest';
import AuthManager from '../src/auth.js';
import { parseAccountAllowedScopes } from '../src/lib/account-allowed-scopes.js';

vi.mock('../src/logger.js', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

const MSA_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

const msalConfig: Configuration = {
  auth: {
    clientId: 'test-client',
    authority: 'https://login.microsoftonline.com/common',
  },
};

const personal = {
  username: 'Me@Outlook.com',
  name: 'Personal',
  homeAccountId: 'personal-oid.' + MSA_TENANT,
  tenantId: MSA_TENANT,
} as AccountInfo;

const work = {
  username: 'me@contoso.com',
  name: 'Work',
  homeAccountId: 'work-oid.contoso-tid',
  tenantId: 'contoso-tid',
} as AccountInfo;

// What an org-mode server with the Outlook tools and shared mailboxes requests
const SERVER_SCOPES = ['User.Read', 'Mail.ReadWrite', 'Mail.Send', 'Mail.Read.Shared'];
const PERSONAL_SCOPES = 'User.Read Mail.ReadWrite Mail.Send';

function createAuth(allowances?: string, serverScopes: string[] = SERVER_SCOPES) {
  const tokenCache = {
    getAllAccounts: vi.fn().mockResolvedValue([personal, work]),
  };
  const acquireTokenSilent = vi.fn().mockResolvedValue({ accessToken: 'token' });
  const auth = new AuthManager(msalConfig, serverScopes);
  Object.assign(auth as unknown as Record<string, unknown>, {
    msalApp: { getTokenCache: vi.fn(() => tokenCache), acquireTokenSilent },
  });
  auth.setAccountAllowedScopes(parseAccountAllowedScopes(allowances));
  return { auth, acquireTokenSilent };
}

describe('parseAccountAllowedScopes', () => {
  it('is undefined when unset', () => {
    expect(parseAccountAllowedScopes(undefined)).toBeUndefined();
  });

  it('reads string and array values, keyed by the lowercased account', () => {
    const parsed = parseAccountAllowedScopes(
      JSON.stringify({
        'Me@Outlook.com': ' User.Read  Mail.Read ',
        'work-oid.contoso-tid': ['Mail.Read.Shared', 'User.Read', 'User.Read'],
      })
    );

    expect(parsed?.get('me@outlook.com')).toEqual(['User.Read', 'Mail.Read']);
    expect(parsed?.get('work-oid.contoso-tid')).toEqual(['Mail.Read.Shared', 'User.Read']);
  });

  it.each([
    ['not JSON', 'me@outlook.com=User.Read'],
    ['an array', '["User.Read"]'],
    ['null', 'null'],
    ['an empty account', '{" ": "User.Read"}'],
    ['an account without scopes', '{"me@outlook.com": "  "}'],
    ['an account with an empty list', '{"me@outlook.com": []}'],
    ['scopes that are not strings', '{"me@outlook.com": [1]}'],
  ])('refuses %s', (_label, value) => {
    expect(() => parseAccountAllowedScopes(value)).toThrow(/account-allowed-scopes/);
  });
});

describe('per-account scopes', () => {
  it('keeps the server scopes for every account when nothing is set', () => {
    const { auth } = createAuth();

    expect(auth.scopesForAccount(personal)).toEqual(SERVER_SCOPES);
    expect(auth.scopesForAccount(work)).toEqual(SERVER_SCOPES);
  });

  it('narrows a named account and leaves the others alone', () => {
    const { auth } = createAuth(JSON.stringify({ 'me@outlook.com': PERSONAL_SCOPES }));

    expect(auth.scopesForAccount(personal)).toEqual(['User.Read', 'Mail.ReadWrite', 'Mail.Send']);
    expect(auth.scopesForAccount(work)).toEqual(SERVER_SCOPES);
  });

  it('matches an account by homeAccountId as well', () => {
    const { auth } = createAuth(JSON.stringify({ [work.homeAccountId]: 'User.Read' }));

    expect(auth.scopesForAccount(work)).toEqual(['User.Read']);
  });

  it('gives accounts without an entry the * ceiling', () => {
    const { auth } = createAuth(
      JSON.stringify({ '*': PERSONAL_SCOPES, 'me@contoso.com': SERVER_SCOPES.join(' ') })
    );

    expect(auth.scopesForAccount(personal)).toEqual(['User.Read', 'Mail.ReadWrite', 'Mail.Send']);
    expect(auth.scopesForAccount(work)).toEqual(SERVER_SCOPES);
  });

  it('lets a higher scope cover a lower one the server requests', () => {
    const auth = new AuthManager(msalConfig, ['User.Read', 'Mail.Read']);
    auth.setAccountAllowedScopes(
      parseAccountAllowedScopes(JSON.stringify({ 'me@outlook.com': 'User.Read Mail.ReadWrite' }))
    );

    expect(auth.scopesForAccount(personal)).toEqual(['User.Read', 'Mail.Read']);
  });

  it('steps a server scope down to the lower one the account is allowed', async () => {
    const { auth, acquireTokenSilent } = createAuth(
      JSON.stringify({ 'me@outlook.com': 'User.Read Mail.Read' }),
      ['User.Read', 'Mail.ReadWrite']
    );

    await auth.getTokenForAccount('me@outlook.com', [['Mail.Read']]);

    expect(acquireTokenSilent.mock.calls[0][0].scopes).toEqual(['User.Read', 'Mail.Read']);
  });

  it('keeps an account whose only scope is a lower one of the server scopes', async () => {
    const { auth, acquireTokenSilent } = createAuth(
      JSON.stringify({ 'me@outlook.com': 'Mail.Read' }),
      ['Mail.ReadWrite']
    );

    await auth.getTokenForAccount('me@outlook.com');

    expect(acquireTokenSilent.mock.calls[0][0].scopes).toEqual(['Mail.Read']);
  });

  it('still refuses a write tool after stepping down to read', async () => {
    const { auth, acquireTokenSilent } = createAuth(
      JSON.stringify({ 'me@outlook.com': 'User.Read Mail.Read' }),
      ['User.Read', 'Mail.ReadWrite']
    );

    await expect(auth.getTokenForAccount('me@outlook.com', [['Mail.ReadWrite']])).rejects.toThrow(
      /is not allowed Mail\.ReadWrite/
    );
    expect(acquireTokenSilent).not.toHaveBeenCalled();
  });

  it('leaves the server scopes as they are when the entry names all of them', () => {
    const server = ['User.Read', 'User.ReadWrite', 'Mail.Read.Shared', 'Mail.ReadWrite.Shared'];
    const auth = new AuthManager(msalConfig, server);
    auth.setAccountAllowedScopes(
      parseAccountAllowedScopes(JSON.stringify({ 'me@outlook.com': server }))
    );

    expect(auth.scopesForAccount(personal)).toEqual(server);
  });

  it('drops a lower scope the entry names next to a higher one', () => {
    const auth = new AuthManager(msalConfig, ['Mail.ReadWrite']);
    auth.setAccountAllowedScopes(
      parseAccountAllowedScopes(JSON.stringify({ 'me@outlook.com': 'Mail.ReadWrite Mail.Read' }))
    );

    expect(auth.scopesForAccount(personal)).toEqual(['Mail.ReadWrite']);
  });

  it('keeps only the highest of the lower scopes the entry names', () => {
    const auth = new AuthManager(msalConfig, ['Files.ReadWrite.All']);
    auth.setAccountAllowedScopes(
      parseAccountAllowedScopes(JSON.stringify({ 'me@outlook.com': 'Files.Read Files.Read.All' }))
    );

    expect(auth.scopesForAccount(personal)).toEqual(['Files.Read.All']);
  });

  it('never requests a scope that neither the server nor the entry names', () => {
    // Both imply ChannelMessage.Read, which Graph does not have
    const auth = new AuthManager(msalConfig, ['ChannelMessage.ReadWrite']);
    auth.setAccountAllowedScopes(
      parseAccountAllowedScopes(JSON.stringify({ 'me@outlook.com': 'ChannelMessage.Read.All' }))
    );

    expect(auth.scopesForAccount(personal)).toEqual([]);
  });

  it('never steps a server scope up', () => {
    const auth = new AuthManager(msalConfig, ['Mail.Read.Shared']);
    auth.setAccountAllowedScopes(
      parseAccountAllowedScopes(JSON.stringify({ 'me@outlook.com': 'Mail.ReadWrite.Shared' }))
    );

    expect(auth.scopesForAccount(personal)).toEqual(['Mail.Read.Shared']);
  });

  it('never widens an account beyond the server scopes', () => {
    const { auth } = createAuth(JSON.stringify({ 'me@outlook.com': 'User.Read Files.ReadWrite' }));

    expect(auth.scopesForAccount(personal)).toEqual(['User.Read']);
  });

  it('requests a token with the account scopes only', async () => {
    const { auth, acquireTokenSilent } = createAuth(
      JSON.stringify({ 'me@outlook.com': PERSONAL_SCOPES })
    );

    await auth.getTokenForAccount('me@outlook.com');
    await auth.getTokenForAccount('me@contoso.com');

    expect(acquireTokenSilent.mock.calls[0][0]).toMatchObject({
      account: personal,
      scopes: ['User.Read', 'Mail.ReadWrite', 'Mail.Send'],
    });
    expect(acquireTokenSilent.mock.calls[1][0]).toMatchObject({
      account: work,
      scopes: SERVER_SCOPES,
    });
  });

  it('narrows the default account in getToken too', async () => {
    const { auth, acquireTokenSilent } = createAuth(
      JSON.stringify({ 'me@outlook.com': PERSONAL_SCOPES })
    );

    // First cached account, as getCurrentAccount falls back to it
    await auth.getToken();

    expect(acquireTokenSilent.mock.calls[0][0].scopes).toEqual([
      'User.Read',
      'Mail.ReadWrite',
      'Mail.Send',
    ]);
  });

  it('refuses a tool the account is not allowed, before fetching a token', async () => {
    const { auth, acquireTokenSilent } = createAuth(
      JSON.stringify({ 'me@outlook.com': PERSONAL_SCOPES })
    );

    await expect(auth.getTokenForAccount('me@outlook.com', [['Mail.Read.Shared']])).rejects.toThrow(
      /'Me@Outlook\.com' is not allowed Mail\.Read\.Shared, which this tool needs/
    );
    expect(acquireTokenSilent).not.toHaveBeenCalled();
  });

  it('runs a tool when one of its scope groups fits the account', async () => {
    const { auth, acquireTokenSilent } = createAuth(
      JSON.stringify({ 'me@outlook.com': PERSONAL_SCOPES })
    );

    await auth.getTokenForAccount('me@outlook.com', [['Mail.Read'], ['Mail.Read.Shared']]);
    await auth.getTokenForAccount('me@contoso.com', [['Mail.Read.Shared']]);

    expect(acquireTokenSilent).toHaveBeenCalledTimes(2);
  });

  it('ignores scope groups the server never requests', async () => {
    const { auth, acquireTokenSilent } = createAuth(
      JSON.stringify({ 'me@outlook.com': PERSONAL_SCOPES })
    );

    // A work-only alternative (Mail.ReadBasic.All) this server does not ask for
    await auth.getTokenForAccount('me@outlook.com', [['Mail.ReadBasic.All']]);

    expect(acquireTokenSilent).toHaveBeenCalledTimes(1);
  });

  it('refuses an account allowed none of the server scopes', async () => {
    const { auth, acquireTokenSilent } = createAuth(
      JSON.stringify({ 'me@outlook.com': 'Files.Read' })
    );

    await expect(auth.getTokenForAccount('me@outlook.com')).rejects.toThrow(
      /allowed none of the scopes this server requests/
    );
    expect(acquireTokenSilent).not.toHaveBeenCalled();
  });
});

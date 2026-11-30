import type AuthManager from './auth.js';
import type { CommandOptions } from './cli.js';

const LOCAL_ACCOUNT_COMMANDS = [
  'login',
  'logout',
  'listAccounts',
  'selectAccount',
  'removeAccount',
  'verifyLogin',
] as const;

function getNonLocalGraphAuth(args: CommandOptions, byotEnabled: boolean): string | null {
  if (args.appMode) return '--app-mode uses application credentials for Graph calls';
  if (args.obo) return '--obo exchanges the incoming token for a Graph token';
  if (args.http && !args.trustProxyAuth) return '--http uses the incoming Graph bearer token';
  if (byotEnabled) return 'MS365_MCP_OAUTH_TOKEN supplies the token for Graph calls';
  return null;
}

function usesLocalMsalAuth(args: CommandOptions, byotEnabled: boolean): boolean {
  return getNonLocalGraphAuth(args, byotEnabled) === null;
}

export function getExpectedAccountInertWarning(
  args: CommandOptions,
  authManager: Pick<AuthManager, 'hasExpectedAccount' | 'isOAuthModeEnabled'>
): string | null {
  if (!authManager.hasExpectedAccount()) return null;

  const nonLocalGraphAuth = getNonLocalGraphAuth(args, authManager.isOAuthModeEnabled());
  if (!nonLocalGraphAuth) return null;

  return (
    `Warning: expected account pinning is configured, but ${nonLocalGraphAuth}. ` +
    'The pin only guards local MSAL auth helpers.'
  );
}

function isLocalAccountCommand(args: CommandOptions): boolean {
  return LOCAL_ACCOUNT_COMMANDS.some((key) => Boolean(args[key]));
}

export function shouldAssertExpectedAccountAtStartup(
  args: CommandOptions,
  authManager: Pick<AuthManager, 'hasExpectedAccount' | 'isOAuthModeEnabled'>
): boolean {
  return (
    authManager.hasExpectedAccount() &&
    usesLocalMsalAuth(args, authManager.isOAuthModeEnabled()) &&
    !isLocalAccountCommand(args)
  );
}

export function shouldUseLocalAuthStorage(args: CommandOptions, byotEnabled: boolean): boolean {
  return (
    !args.appMode &&
    (!args.http ||
      usesLocalMsalAuth(args, byotEnabled) ||
      Boolean(args.enableAuthTools) ||
      isLocalAccountCommand(args))
  );
}

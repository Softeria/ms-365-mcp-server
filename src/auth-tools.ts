import { z } from 'zod';
import type { McpServer, ToolAnnotations, ToolCallback } from '@modelcontextprotocol/server';
import AuthManager from './auth.js';
import { withServedInputSchema } from './lib/body-schema-budget.js';
import logger from './logger.js';
import { getRequestTokens } from './request-context.js';
import { combineToolFilters } from './lib/tool-filter.js';

export interface AuthToolsOptions {
  /** --enabled-tools regex; applied to the account tools like to every other tool. */
  enabledTools?: string;
  disabledTools?: string;
  /** --read-only: skip the account tools whose readOnlyHint is not true. */
  readOnly?: boolean;
}

export function registerAuthTools(
  mcpServer: McpServer,
  authManager: AuthManager,
  options: AuthToolsOptions = {}
): void {
  let enabledToolsRegex: RegExp | undefined;
  if (options.enabledTools) {
    try {
      enabledToolsRegex = new RegExp(options.enabledTools, 'i');
    } catch {
      // Same as the Graph tools: an invalid pattern is ignored (and logged there).
    }
  }
  const toolFilter = combineToolFilters(enabledToolsRegex, options.disabledTools);
  // Same gate as the utility tools (#440): --read-only keeps only readOnlyHint: true.
  const register = <Shape extends z.ZodRawShape>(
    name: string,
    config: { description: string; inputSchema: z.ZodObject<Shape>; annotations: ToolAnnotations },
    cb: ToolCallback<z.ZodObject<Shape>>
  ): void => {
    if (options.readOnly && config.annotations.readOnlyHint !== true) return;
    if (toolFilter && !toolFilter.test(name)) return;
    mcpServer.registerTool(
      name,
      { ...config, inputSchema: withServedInputSchema(config.inputSchema, name) },
      cb
    );
  };
  register(
    'login',
    {
      description: 'Authenticate with Microsoft account',
      inputSchema: z.object({
        force: z.boolean().default(false).describe('Force a new login even if already logged in'),
      }),
      annotations: { title: 'login', readOnlyHint: false, openWorldHint: false },
    },
    async ({ force }) => {
      try {
        if (!force) {
          const loginStatus = await authManager.testLogin();
          if (loginStatus.success) {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    status: 'Already logged in',
                    ...loginStatus,
                  }),
                },
              ],
            };
          }
        }

        if (authManager.getUseInteractiveAuth()) {
          await authManager.acquireTokenInteractive();
          const loginResult = await authManager.testLogin();
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'Login successful',
                  ...loginResult,
                }),
              },
            ],
          };
        }

        // resolve() is the device-code callback: it fires as soon as there is a code to
        // show, because the user cannot enter a code this tool is still holding. Anything
        // that fails after that - a rejected account, a cache write that never landed -
        // arrives with this promise already settled, so reject() is a no-op. The log and
        // the failure `verify login` reports are what surface it (issue #648).
        const text = await new Promise<string>((resolve, reject) => {
          authManager.acquireTokenByDeviceCode(resolve).catch((error: Error) => {
            logger.error(`Device code login failed after the code was issued: ${error.message}`);
            reject(error);
          });
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: 'device_code_required',
                message: text.trim(),
              }),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: `Authentication failed: ${(error as Error).message}` }),
            },
          ],
        };
      }
    }
  );

  register(
    'logout',
    {
      description: 'Log out from Microsoft account',
      inputSchema: z.object({}),
      annotations: { title: 'logout', readOnlyHint: false, openWorldHint: false },
    },
    async () => {
      try {
        await authManager.logout();
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ message: 'Logged out successfully' }),
            },
          ],
        };
      } catch {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: 'Logout failed' }),
            },
          ],
        };
      }
    }
  );

  register(
    'verify-login',
    {
      description: 'Check current Microsoft authentication status',
      inputSchema: z.object({}),
      annotations: { title: 'verify-login', readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      let testResult: Awaited<ReturnType<AuthManager['testLogin']>>;
      try {
        testResult = await authManager.testLogin();
      } catch (error) {
        testResult = {
          success: false,
          message: `Login failed: ${(error as Error).message}`,
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(testResult),
          },
        ],
      };
    }
  );

  register(
    'list-accounts',
    {
      description:
        'List all Microsoft accounts configured in this server. Use this to discover available account emails before making tool calls. Reflects accounts added mid-session via --login.',
      inputSchema: z.object({}),
      annotations: {
        title: 'list-accounts',
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const accounts = await authManager.listAccounts();
        const selectedAccountId = authManager.getSelectedAccountId();
        const pinnedMode = authManager.hasExpectedAccount();
        // OAuth bearer requests always use the connecting client's identity, so
        // cached accounts are not reachable via the account parameter (discussion #467).
        const oauthBearerMode = authManager.isOAuthModeEnabled() || Boolean(getRequestTokens());
        const result = accounts.map((account) => ({
          email: account.username || 'unknown',
          name: account.name,
          isDefault: account.homeAccountId === selectedAccountId,
        }));

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                accounts: result,
                count: result.length,
                tip: pinnedMode
                  ? 'Expected account pinning is configured; account parameters are disabled.'
                  : oauthBearerMode
                    ? "This server is in HTTP/OAuth mode: every request uses the identity of the connecting client's bearer token. The cached accounts listed here cannot be targeted via the 'account' parameter; reconnect the MCP client as the desired account instead."
                    : "Pass the 'email' value as the 'account' parameter in any tool call to target a specific account.",
              }),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: `Failed to list accounts: ${(error as Error).message}`,
              }),
            },
          ],
          isError: true,
        };
      }
    }
  );

  register(
    'select-account',
    {
      description:
        'Select a Microsoft account as the default. Accepts email address (e.g. user@outlook.com) or account ID. Use list-accounts to discover available accounts.',
      inputSchema: z.object({
        account: z.string().describe('Email address or account ID of the account to select'),
      }),
      annotations: { title: 'select-account', readOnlyHint: false, openWorldHint: false },
    },
    async ({ account }) => {
      try {
        await authManager.selectAccount(account);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ message: `Selected account: ${account}` }),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: `Failed to select account: ${(error as Error).message}`,
              }),
            },
          ],
          isError: true,
        };
      }
    }
  );

  register(
    'remove-account',
    {
      description:
        'Remove a Microsoft account from the cache. Accepts email address (e.g. user@outlook.com) or account ID. Use list-accounts to discover available accounts.',
      inputSchema: z.object({
        account: z.string().describe('Email address or account ID of the account to remove'),
      }),
      annotations: { title: 'remove-account', readOnlyHint: false, openWorldHint: false },
    },
    async ({ account }) => {
      try {
        const success = await authManager.removeAccount(account);
        if (success) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ message: `Removed account: ${account}` }),
              },
            ],
          };
        } else {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: `Failed to remove account from cache: ${account}` }),
              },
            ],
            isError: true,
          };
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: `Failed to remove account: ${(error as Error).message}`,
              }),
            },
          ],
          isError: true,
        };
      }
    }
  );
}

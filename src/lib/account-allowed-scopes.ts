export const ACCOUNT_ALLOWED_SCOPES_ENV = 'MS365_MCP_ACCOUNT_ALLOWED_SCOPES';

export const ACCOUNT_ALLOWED_SCOPES_SOURCE = `--account-allowed-scopes / ${ACCOUNT_ALLOWED_SCOPES_ENV}`;

/** The key whose scopes apply to every account without an entry of its own. */
export const ANY_OTHER_ACCOUNT = '*';

function splitScopes(value: string): string[] {
  return Array.from(new Set(value.trim().split(/\s+/).filter(Boolean)));
}

/**
 * Parses --account-allowed-scopes / MS365_MCP_ACCOUNT_ALLOWED_SCOPES: a JSON object from an
 * account (its email or homeAccountId) to the scopes that account may use, written as a
 * whitespace-separated string or an array. Keys are lowercased, so they match
 * case-insensitively; the key `*` covers every account without an entry of its own.
 *
 * Returns undefined when unset and throws on anything malformed, so a typo never silently
 * leaves an account with the server's full scopes.
 */
export function parseAccountAllowedScopes(value?: string): Map<string, string[]> | undefined {
  if (value === undefined) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(
      `${ACCOUNT_ALLOWED_SCOPES_SOURCE} must be a JSON object such as {"me@outlook.com": "User.Read Mail.Read"}.`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `${ACCOUNT_ALLOWED_SCOPES_SOURCE} must be a JSON object from an account to its scopes.`
    );
  }

  const allowances = new Map<string, string[]>();
  for (const [account, scopes] of Object.entries(parsed as Record<string, unknown>)) {
    const key = account.trim().toLowerCase();
    if (!key) {
      throw new Error(`${ACCOUNT_ALLOWED_SCOPES_SOURCE} names an empty account.`);
    }
    const list =
      typeof scopes === 'string'
        ? splitScopes(scopes)
        : Array.isArray(scopes) && scopes.every((scope) => typeof scope === 'string')
          ? splitScopes(scopes.join(' '))
          : undefined;
    if (!list || list.length === 0) {
      throw new Error(`${ACCOUNT_ALLOWED_SCOPES_SOURCE} gives no scopes for '${account}'.`);
    }
    allowances.set(key, list);
  }
  return allowances;
}

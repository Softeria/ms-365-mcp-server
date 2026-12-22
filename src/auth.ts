import type { AccountInfo, Configuration, ICachePlugin, TokenCacheContext } from '@azure/msal-node';
import { AuthError, PublicClientApplication } from '@azure/msal-node';
import logger from './logger.js';
import { describeText } from './lib/log-safe.js';
import { isOperationAllowed, type ToolAccess } from './lib/destructive-ops.js';
import { combineToolFilters, type ToolFilter } from './lib/tool-filter.js';
import { ACCOUNT_ALLOWED_SCOPES_SOURCE, ANY_OTHER_ACCOUNT } from './lib/account-allowed-scopes.js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { getSecrets, type AppSecrets } from './secrets.js';
import {
  AppTokenClient,
  describeAppToken,
  managedIdentitySecrets,
  usesManagedIdentity,
} from './app-mode.js';
import { getCloudEndpoints, getDefaultClientId, getGraphBaseUrl } from './cloud-config.js';
import {
  dedupeRefreshTokens,
  type CanonicalKeyFor,
  type DroppedRefreshToken,
  type RefreshTokenDedupe,
} from './lib/cache-dedupe.js';
import {
  createTokenCacheStorage,
  DefaultTokenCacheStorage,
  getSelectedAccountPath,
  getTokenCachePath,
  pickNewest,
  type TokenCacheStorage,
  unwrapCache,
  wrapCache,
} from './token-cache-storage.js';

interface EndpointConfig {
  pathPattern: string;
  method: string;
  toolName: string;
  // A flat string[] is a single AND-group (all scopes required). A nested string[][]
  // expresses alternatives: the endpoint is satisfied if ALL scopes in ANY one group are
  // held (e.g. copilot-retrieve needs Files.Read.All + Sites.Read.All, OR ExternalItem.Read.All).
  scopes?: string[] | string[][];
  workScopes?: string[] | string[][];
  // Application permissions for --app-mode. Only endpoints that have this field exist there.
  appScopes?: string[] | string[][];
  llmTip?: string;
  readOnly?: boolean;
  presets?: string[]; // Presets this endpoint belongs to (mail, outlook, personal, ...)
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const endpointsData = JSON.parse(
  readFileSync(path.join(__dirname, 'endpoints.json'), 'utf8')
) as EndpointConfig[];

const endpoints = {
  default: endpointsData,
};

/**
 * Creates MSAL configuration from secrets.
 * This is called during AuthManager initialization.
 */
function createMsalConfig(secrets: AppSecrets): Configuration {
  const cloudEndpoints = getCloudEndpoints(secrets.cloudType);
  return {
    auth: {
      clientId: secrets.clientId || getDefaultClientId(secrets.cloudType),
      authority: `${cloudEndpoints.authority}/${secrets.tenantId || 'common'}`,
    },
  };
}

/**
 * Duplicate refresh tokens are a property of the cache, not of one read, so the warning
 * belongs to the process rather than to every access that reloads the same file.
 */
const warnedDuplicateRefreshTokens = new Set<string>();

/**
 * Accounts whose duplicate refresh tokens the last load could not rank. Per account, not
 * one flag for the cache: the remedy is a logout, which drops every account, so blaming
 * A's failure on B's duplicate would talk someone into signing all of them out.
 */
let unresolvedDuplicateAccounts = new Set<string>();

/** Test seam: the warnings above are deduplicated for the process lifetime. */
export function resetRefreshTokenWarningsForTests(): void {
  warnedDuplicateRefreshTokens.clear();
  unresolvedDuplicateAccounts = new Set<string>();
}

/**
 * MSAL's own key builder, reached through the NodeStorage behind the token cache.
 *
 * Not exported from the package root and deep imports are blocked, so this hop is the only
 * way to ask MSAL instead of reimplementing its format - and reimplementing the format is
 * what made this mess. Anything unexpected returns undefined, which skips the pass.
 */
function canonicalKeyResolver(tokenCache: unknown): CanonicalKeyFor | undefined {
  const storage = (tokenCache as { storage?: { generateCredentialKey?: unknown } })?.storage;
  const generate = storage?.generateCredentialKey;
  if (typeof generate !== 'function') return undefined;

  return (entity) => {
    if (!entity.home_account_id || !entity.environment || !entity.client_id) return undefined;
    try {
      const key = (generate as (c: unknown) => unknown).call(storage, {
        homeAccountId: entity.home_account_id,
        environment: entity.environment,
        credentialType: 'RefreshToken',
        clientId: entity.client_id,
        ...(entity.family_id ? { familyId: entity.family_id } : {}),
        // Each of these owns a segment of the key. MSAL does not put them on refresh tokens
        // today, but a serialized entity can carry them, and dropping them would map two
        // different credentials onto one key - and then this deletes a live one
        ...(entity.realm ? { realm: entity.realm } : {}),
        ...(entity.target ? { target: entity.target } : {}),
        ...(entity.token_type ? { tokenType: entity.token_type } : {}),
        secret: entity.secret ?? '',
      });
      return typeof key === 'string' ? key : undefined;
    } catch {
      return undefined;
    }
  };
}

function pruneDuplicateRefreshTokens(data: string, tokenCache?: unknown): RefreshTokenDedupe {
  const result = dedupeRefreshTokens(
    data,
    tokenCache === undefined ? undefined : canonicalKeyResolver(tokenCache)
  );

  for (const drop of result.dropped) {
    const signature = `${drop.environment}->${drop.keptEnvironment}`;
    if (warnedDuplicateRefreshTokens.has(signature)) continue;
    warnedDuplicateRefreshTokens.add(signature);
    logger.warn(
      `Dropped a stale refresh token cached under ${drop.environment}, keeping the one under ` +
        `${drop.keptEnvironment}. MSAL treats those as the same account and spends whichever it ` +
        `finds first, which is what strands a sign-in on a months-old token (issue #648).`
    );
  }

  unresolvedDuplicateAccounts = new Set(result.ambiguousAccounts);

  if (result.ambiguous > 0 && !warnedDuplicateRefreshTokens.has('ambiguous')) {
    warnedDuplicateRefreshTokens.add('ambiguous');
    logger.warn(
      `The auth cache holds ${result.ambiguous} set(s) of duplicate refresh tokens with nothing to ` +
        `say which is current, so they were left alone. If silent refresh keeps failing for an ` +
        `account, log out and sign in again to clear them.`
    );
  }

  return result;
}

/**
 * Removes the dropped entries from the store MSAL actually reads.
 *
 * `deserialize` merges into the key-value store instead of replacing it, so a key removed
 * from the blob survives in the store `getRefreshToken` reads - and `serialize()` writes it
 * straight back out. Pruning the blob alone only works while that store is still empty,
 * which is the first access after startup and nothing else (issue #648).
 *
 * `getKVStore()` hands back the live object so deleting sticks. Not via setCache: that
 * emits a change event, and a prune is no reason to force a write.
 */
function dropFromKVStore(tokenCache: unknown, dropped: DroppedRefreshToken[]): void {
  if (dropped.length === 0) return;
  const store = (tokenCache as { getKVStore?: () => Record<string, unknown> }).getKVStore?.();
  if (!store) return;
  for (const drop of dropped) {
    delete store[drop.key];
  }
}

/** How long to wait before a second look at the cache, when the first came up short. */
const PERSISTENCE_RECHECK_MS = 150;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Refresh token secrets a serialized cache holds for one account. `undefined` means the
 * blob did not read back as a cache at all, which is not the same as holding no tokens.
 */
function persistedRefreshTokens(cacheJson: string, homeAccountId: string): Set<string> | undefined {
  let refreshTokens: unknown;
  try {
    const parsed: unknown = JSON.parse(cacheJson);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    refreshTokens = (parsed as { RefreshToken?: unknown }).RefreshToken;
  } catch {
    return undefined;
  }

  const secrets = new Set<string>();
  // A cache with no refresh tokens at all is readable and simply empty.
  if (typeof refreshTokens !== 'object' || refreshTokens === null) return secrets;

  for (const entity of Object.values(refreshTokens as Record<string, unknown>)) {
    if (typeof entity !== 'object' || entity === null) continue;
    const credential = entity as { home_account_id?: string; secret?: string };
    if (credential.home_account_id !== homeAccountId) continue;
    if (credential.secret) secrets.add(credential.secret);
  }
  return secrets;
}

/**
 * Builds an MSAL cache plugin that keeps the file-backed token cache coherent across
 * concurrent processes. In the common stdio deployment several MCP server processes share
 * one token cache file. Microsoft rotates refresh tokens on silent refresh, so without this
 * plugin a process holds whatever it loaded at startup and fails once a sibling rotates the
 * refresh token on disk (invalid_grant / no_tokens_found). See issue #545.
 *
 * MSAL invokes beforeCacheAccess/afterCacheAccess around every cache operation, so:
 *  - beforeCacheAccess reloads the newest persisted cache into MSAL right before each access,
 *    collapsing duplicate refresh tokens on the way in (see cache-dedupe, issue #648)
 *  - afterCacheAccess persists (atomically, via storage) only when MSAL changed the cache
 * This preserves the existing cache envelope (wrapCache) and the storage provider's
 * fail-closed semantics.
 *
 * This is best-effort, last-writer-wins reconciliation (the storage layer breaks ties via
 * the savedAt stamp), not a cross-process lock. It closes the dominant #545 window - a
 * long-lived sibling refreshing against a token another process already rotated on disk.
 * Two known limits remain, both accepted as out of scope in the #545 discussion:
 *  - Two processes refreshing the very same refresh token at the same instant can still race.
 *  - A sibling logout is not reflected in an already-running process: load() returns nothing
 *    so the deletion is not picked up (the deserialize is guarded on a present cache), and a
 *    later successful silent acquire here persists the in-memory cache, recreating the file.
 */
export function buildDiskCoherencyCachePlugin(storage: TokenCacheStorage): ICachePlugin {
  return {
    beforeCacheAccess: async (context: TokenCacheContext) => {
      try {
        const cacheRaw = await storage.load('token-cache');
        if (cacheRaw) {
          const pruned = pruneDuplicateRefreshTokens(
            unwrapCache(cacheRaw).data,
            context.tokenCache
          );
          context.tokenCache.deserialize(pruned.data);
          dropFromKVStore(context.tokenCache, pruned.dropped);
        }
      } catch (error) {
        logger.error(`Error reloading token cache: ${(error as Error).message}`);
        if (storage.failClosed) {
          throw error;
        }
      }
    },
    afterCacheAccess: async (context: TokenCacheContext) => {
      if (!context.cacheHasChanged) {
        return;
      }
      try {
        await storage.save('token-cache', wrapCache(context.tokenCache.serialize()));
      } catch (error) {
        logger.error(`Error saving token cache: ${(error as Error).message}`);
        if (storage.failClosed) {
          throw error;
        }
      }
    },
  };
}

interface ScopeHierarchy {
  [key: string]: string[];
}

const SCOPE_HIERARCHY: ScopeHierarchy = {
  'Chat.ReadWrite': ['Chat.Read', 'Chat.ReadBasic', 'ChatMessage.Read'],
  'Chat.Read': ['Chat.ReadBasic', 'ChatMessage.Read'],
  'Mail.ReadWrite': ['Mail.Read'],
  'Calendars.ReadWrite': ['Calendars.Read'],
  'Files.ReadWrite': ['Files.Read'],
  'Tasks.ReadWrite': ['Tasks.Read'],
  'Contacts.ReadWrite': ['Contacts.Read'],
};

interface AllowedScopeOptions {
  orgMode?: boolean;
  appMode?: boolean;
  enabledTools?: string;
  disabledTools?: string;
  readOnly?: boolean;
  noDelete?: boolean;
  allowedScopes?: string;
  extraScopes?: string;
}

interface DisabledToolScope {
  toolName: string;
  requiredScopes: string[];
  missingScopes: string[];
}

interface ScopeDiagnostics {
  permissions: string[];
  toolPermissions: string[];
  effectivePermissions: string[];
  allowedScopes?: string[];
  disabledTools: DisabledToolScope[];
  missingAllowedScopesForTools: string[];
  extraAllowedScopesNotUsedByTools: string[];
}

/**
 * Which endpoints.json field decides a tool: `scopes` (personal), `scopes` + `workScopes`
 * (org), or `appScopes` alone (app). `true`/`false` mean org/personal for older callers.
 */
export type ScopeMode = 'personal' | 'org' | 'app';

function toScopeMode(mode: boolean | ScopeMode = false): ScopeMode {
  if (mode === true) return 'org';
  if (mode === false) return 'personal';
  return mode;
}

export function scopeModeFor(options: { orgMode?: boolean; appMode?: boolean }): ScopeMode {
  if (options.appMode) return 'app';
  return options.orgMode ? 'org' : 'personal';
}

type ScopeFields = Pick<EndpointConfig, 'scopes' | 'workScopes' | 'appScopes'>;

/** Whether an endpoint exists at all in this mode, before read-only, tool filters and allowlists. */
export function isEndpointInScopeMode(
  endpoint: ScopeFields | undefined,
  mode: boolean | ScopeMode = false
): boolean {
  const scopeMode = toScopeMode(mode);
  if (scopeMode === 'app') return endpoint?.appScopes !== undefined;
  if (scopeMode === 'personal' && endpoint && !endpoint.scopes && endpoint.workScopes) return false;
  return true;
}

function parseAllowedScopes(value?: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  return Array.from(new Set(value.trim().split(/\s+/).filter(Boolean)));
}

function getEndpointRequiredScopes(
  endpoint: ScopeFields | undefined,
  includeWorkAccountScopes: boolean | ScopeMode = false
): string[] {
  if (!endpoint) {
    return [];
  }

  const scopes = new Set<string>();
  getEndpointScopeGroups(endpoint, includeWorkAccountScopes).forEach((group) =>
    group.forEach((scope) => scopes.add(scope))
  );
  return Array.from(scopes);
}

/**
 * Normalizes a scopes/workScopes value into a list of alternative AND-groups.
 * A flat string[] becomes a single group; a nested string[][] is already groups.
 */
function toScopeGroups(value?: string[] | string[][]): string[][] {
  if (!value || value.length === 0) {
    return [];
  }
  return Array.isArray(value[0]) ? (value as string[][]) : [value as string[]];
}

/**
 * Returns the alternative scope groups for an endpoint. The endpoint is satisfied if ALL
 * scopes in ANY single group are held. scopes and workScopes are mutually exclusive per
 * endpoints.json validation, so in practice only one side contributes groups.
 */
function getEndpointScopeGroups(
  endpoint: ScopeFields | undefined,
  includeWorkAccountScopes: boolean | ScopeMode = false
): string[][] {
  if (!endpoint) {
    return [];
  }
  const mode = toScopeMode(includeWorkAccountScopes);
  if (mode === 'app') {
    return toScopeGroups(endpoint.appScopes);
  }
  const groups = [...toScopeGroups(endpoint.scopes)];
  if (mode === 'org') {
    groups.push(...toScopeGroups(endpoint.workScopes));
  }
  return groups;
}

/**
 * The scopes to request at login for an endpoint: the primary (first) group only.
 * Microsoft's guidance is to consent to least-privileged scopes and add higher-privileged
 * ones on demand, so for OR-group endpoints we request the first group and leave the rest
 * to --extra-scopes. Flat (single-group) endpoints are unaffected.
 */
function getEndpointLoginScopes(
  endpoint: ScopeFields | undefined,
  includeWorkAccountScopes: boolean | ScopeMode = false
): string[] {
  const groups = getEndpointScopeGroups(endpoint, includeWorkAccountScopes);
  return groups.length > 0 ? groups[0] : [];
}

/**
 * Gate check for OR-group endpoints. Returns [] (allowed) if any group is fully covered by
 * allowedScopes; otherwise the missing scopes of the closest group (fewest missing), for
 * diagnostics. With a single group this matches getMissingAllowedScopes.
 */
function getMissingAllowedScopesForGroups(
  scopeGroups: string[][],
  allowedScopes?: string[]
): string[] {
  if (allowedScopes === undefined || scopeGroups.length === 0) {
    return [];
  }
  const coveredAllowedScopes = new Set(collapseScopeHierarchy(allowedScopes));
  let closest: string[] | undefined;
  for (const group of scopeGroups) {
    const missing = group.filter((scope) => !coveredAllowedScopes.has(scope));
    if (missing.length === 0) {
      return [];
    }
    if (!closest || missing.length < closest.length) {
      closest = missing;
    }
  }
  return closest ?? [];
}

/**
 * The scopes actually requested at login for an endpoint, honoring an optional allowlist.
 *
 * Without an allowlist this is the primary (first) group, per least-privilege (matches
 * getEndpointLoginScopes). With an allowlist it is the first group fully covered by the
 * allowlist, so an OR-group endpoint enabled via a non-primary alternative requests that
 * alternative's scopes and never scopes outside the allowlist. Returns [] when no group is
 * satisfied - the same allowlist disables the endpoint in that case (see
 * getMissingAllowedScopesForGroups), so it contributes no scopes.
 */
function getEndpointEffectiveLoginScopes(
  scopeGroups: string[][],
  allowedScopes?: string[]
): string[] {
  if (scopeGroups.length === 0) {
    return [];
  }
  if (allowedScopes === undefined) {
    return scopeGroups[0];
  }
  const coveredAllowedScopes = new Set(collapseScopeHierarchy(allowedScopes));
  const satisfied = scopeGroups.find((group) =>
    group.every((scope) => coveredAllowedScopes.has(scope))
  );
  return satisfied ?? [];
}

function collapseRedundantScopes(scopes: string[]): string[] {
  const scopesSet = new Set(scopes);

  // Scope hierarchy: a higher scope (ReadWrite) includes the permissions of its
  // lower scopes (Read, ReadBasic), so drop every lower scope that is present -
  // each on its own, since any subset of them is equally redundant.
  // Do NOT upgrade Read to ReadWrite if we only have Read scopes.
  Object.entries(SCOPE_HIERARCHY).forEach(([higherScope, lowerScopes]) => {
    if (scopesSet.has(higherScope)) {
      lowerScopes.forEach((scope) => scopesSet.delete(scope));
    }
  });

  return Array.from(scopesSet);
}

function buildScopesFromEndpoints(
  includeWorkAccountScopes: boolean = false,
  enabledToolsPattern?: string,
  readOnly: boolean = false,
  noDelete: boolean = false,
  disabledToolsPattern?: string
): string[] {
  const scopesSet = new Set<string>();

  // Create regex for tool filtering if pattern is provided
  let enabledToolsRegex: RegExp | undefined;
  if (enabledToolsPattern) {
    try {
      enabledToolsRegex = new RegExp(enabledToolsPattern, 'i');
      logger.info(`Building scopes with tool filter pattern: ${enabledToolsPattern}`);
    } catch {
      logger.error(
        `Invalid tool filter regex pattern: ${enabledToolsPattern}. Building scopes without filter.`
      );
    }
  }
  const toolFilter = combineToolFilters(enabledToolsRegex, disabledToolsPattern);

  endpoints.default.forEach((endpoint) => {
    if (!isOperationAllowed(endpoint.method, endpoint, { readOnly, noDelete })) {
      return;
    }

    // Skip endpoints that don't match the tool filter
    if (toolFilter && !toolFilter.test(endpoint.toolName)) {
      return;
    }

    // Skip endpoints that only have workScopes if not in work mode
    if (!isEndpointInScopeMode(endpoint, includeWorkAccountScopes)) {
      return;
    }

    getEndpointLoginScopes(endpoint, includeWorkAccountScopes).forEach((scope) =>
      scopesSet.add(scope)
    );
  });

  const scopes = collapseRedundantScopes(Array.from(scopesSet));
  if (enabledToolsPattern) {
    logger.info(`Built ${scopes.length} scopes for filtered tools: ${scopes.join(', ')}`);
  }

  return scopes;
}

function lowerScopesFor(scope: string): string[] {
  const lowerScopes = new Set(SCOPE_HIERARCHY[scope] ?? []);

  if (scope.endsWith('.ReadWrite.All')) {
    const readAllScope = scope.replace(/\.ReadWrite\.All$/, '.Read.All');
    const readWriteScope = scope.replace(/\.ReadWrite\.All$/, '.ReadWrite');
    const readScope = scope.replace(/\.ReadWrite\.All$/, '.Read');
    lowerScopes.add(readAllScope);
    lowerScopes.add(readWriteScope);
    lowerScopes.add(readScope);
  } else if (scope.endsWith('.ReadWrite.Shared')) {
    lowerScopes.add(scope.replace(/\.ReadWrite\.Shared$/, '.Read.Shared'));
  } else if (scope.endsWith('.ReadWrite')) {
    lowerScopes.add(scope.replace(/\.ReadWrite$/, '.Read'));
  } else if (scope.endsWith('.Read.All')) {
    lowerScopes.add(scope.replace(/\.Read\.All$/, '.Read'));
  }

  return Array.from(lowerScopes);
}

function addImpliedScopes(scope: string, scopesSet: Set<string>): void {
  for (const lowerScope of lowerScopesFor(scope)) {
    if (!scopesSet.has(lowerScope)) {
      scopesSet.add(lowerScope);
      addImpliedScopes(lowerScope, scopesSet);
    }
  }
}

function collapseScopeHierarchy(scopes: string[]): string[] {
  const scopesSet = new Set(scopes);
  for (const scope of scopes) {
    addImpliedScopes(scope, scopesSet);
  }
  return Array.from(scopesSet);
}

function getMissingAllowedScopes(requiredScopes: string[], allowedScopes?: string[]): string[] {
  if (allowedScopes === undefined) {
    return [];
  }

  const coveredAllowedScopes = new Set(collapseScopeHierarchy(allowedScopes));
  return requiredScopes.filter((scope) => !coveredAllowedScopes.has(scope));
}

function isScopeUsedByTools(allowedScope: string, toolScopes: string[]): boolean {
  const coveredByAllowedScope = new Set(collapseScopeHierarchy([allowedScope]));
  return toolScopes.some((scope) => coveredByAllowedScope.has(scope));
}

function endpointMatchesNormalToolSurface(
  endpoint: EndpointConfig,
  includeWorkAccountScopes: boolean | ScopeMode,
  toolFilter?: ToolFilter,
  access: ToolAccess = {}
): boolean {
  if (!isOperationAllowed(endpoint.method, endpoint, access)) {
    return false;
  }

  if (toolFilter && !toolFilter.test(endpoint.toolName)) {
    return false;
  }

  return isEndpointInScopeMode(endpoint, includeWorkAccountScopes);
}

function buildAllowedScopeDiagnostics(options: AllowedScopeOptions = {}): ScopeDiagnostics {
  const allowedScopes = parseAllowedScopes(options.allowedScopes);
  let enabledToolsRegex: RegExp | undefined;
  if (options.enabledTools) {
    try {
      enabledToolsRegex = new RegExp(options.enabledTools, 'i');
    } catch {
      logger.error(
        `Invalid tool filter regex pattern: ${options.enabledTools}. Building diagnostics without filter.`
      );
    }
  }
  const toolFilter = combineToolFilters(enabledToolsRegex, options.disabledTools);

  const normalToolScopes = new Set<string>();
  const effectiveToolScopes = new Set<string>();
  // Union of every group's scopes for passing tools, used only to judge whether an
  // allowed scope is used by some tool (an OR-group's non-primary scopes still count).
  const effectiveToolScopesAllGroups = new Set<string>();
  const disabledTools: DisabledToolScope[] = [];
  const mode = scopeModeFor(options);

  for (const endpoint of endpoints.default) {
    if (!endpointMatchesNormalToolSurface(endpoint, mode, toolFilter, options)) {
      continue;
    }

    const scopeGroups = getEndpointScopeGroups(endpoint, mode);
    const loginScopes = getEndpointLoginScopes(endpoint, mode);
    const allScopes = getEndpointRequiredScopes(endpoint, mode);
    loginScopes.forEach((scope) => normalToolScopes.add(scope));

    const missingScopes = getMissingAllowedScopesForGroups(scopeGroups, allowedScopes);
    if (missingScopes.length > 0) {
      disabledTools.push({
        toolName: endpoint.toolName,
        requiredScopes: allScopes.sort((a, b) => a.localeCompare(b)),
        missingScopes: missingScopes.sort((a, b) => a.localeCompare(b)),
      });
      continue;
    }

    // Request the group that actually satisfied the allowlist, not unconditionally the
    // primary group. For an OR-group endpoint enabled via a non-primary alternative, requesting
    // the primary group would both leak scopes outside the allowlist and omit the scope the
    // tool was enabled for. Without an allowlist this is the primary group, unchanged.
    getEndpointEffectiveLoginScopes(scopeGroups, allowedScopes).forEach((scope) =>
      effectiveToolScopes.add(scope)
    );
    allScopes.forEach((scope) => effectiveToolScopesAllGroups.add(scope));
  }

  const toolPermissions = collapseRedundantScopes(Array.from(normalToolScopes)).sort((a, b) =>
    a.localeCompare(b)
  );
  const effectivePermissions = collapseRedundantScopes(Array.from(effectiveToolScopes)).sort(
    (a, b) => a.localeCompare(b)
  );
  const sortedAllowedScopes = allowedScopes
    ? [...allowedScopes].sort((a, b) => a.localeCompare(b))
    : undefined;
  const missingAllowedScopesForTools = Array.from(
    new Set(disabledTools.flatMap((tool) => tool.missingScopes))
  ).sort((a, b) => a.localeCompare(b));
  const allEffectiveToolScopes = Array.from(effectiveToolScopesAllGroups);
  const extraAllowedScopesNotUsedByTools =
    sortedAllowedScopes?.filter((scope) => !isScopeUsedByTools(scope, allEffectiveToolScopes)) ??
    [];

  return {
    permissions: effectivePermissions,
    toolPermissions,
    effectivePermissions,
    ...(sortedAllowedScopes ? { allowedScopes: sortedAllowedScopes } : {}),
    disabledTools,
    missingAllowedScopesForTools,
    extraAllowedScopesNotUsedByTools,
  };
}

function resolveAuthScopes(options: AllowedScopeOptions = {}): string[] {
  const toolScopes = buildAllowedScopeDiagnostics(options).effectivePermissions;
  // Extra scopes are appended verbatim to the token request, independent of the tool
  // surface and the allowed-scopes filter. They let a user on their own app registration
  // request scopes no bundled tool needs (e.g. CopilotPackages.ReadWrite.All) and then
  // drive the matching endpoints via graph-batch.
  const extraScopes = parseAllowedScopes(options.extraScopes);
  if (!extraScopes || extraScopes.length === 0) {
    return toolScopes;
  }
  return Array.from(new Set([...toolScopes, ...extraScopes]));
}

function buildScopeDiagnostics(
  toolScopes: string[],
  allowedScopesInput: string[]
): ScopeDiagnostics {
  const toolPermissions = [...toolScopes].sort((a, b) => a.localeCompare(b));
  const coveredAllowedScopes = new Set(collapseScopeHierarchy(allowedScopesInput));
  const missingAllowedScopesForTools = toolPermissions.filter(
    (scope) => !coveredAllowedScopes.has(scope)
  );

  return {
    permissions: toolPermissions.filter((scope) => coveredAllowedScopes.has(scope)),
    toolPermissions,
    effectivePermissions: toolPermissions.filter((scope) => coveredAllowedScopes.has(scope)),
    allowedScopes: [...allowedScopesInput].sort((a, b) => a.localeCompare(b)),
    disabledTools: [],
    missingAllowedScopesForTools,
    extraAllowedScopesNotUsedByTools: [...allowedScopesInput]
      .sort((a, b) => a.localeCompare(b))
      .filter((scope) => !isScopeUsedByTools(scope, toolPermissions)),
  };
}

interface LoginTestResult {
  success: boolean;
  message: string;
  userData?: {
    displayName: string;
    userPrincipalName: string;
  };
  appData?: {
    appId?: string;
    tenantId?: string;
    roles: string[];
  };
}

interface ExpectedAccountOptions {
  expectedUsername?: string;
  expectedHomeAccountId?: string;
}

interface AuthManagerCreateOptions {
  storage?: TokenCacheStorage;
  /** --app-mode: client-credentials tokens instead of a signed-in account. */
  appMode?: boolean;
  /** --account-allowed-scopes, parsed: each named account's scope ceiling. */
  accountAllowedScopes?: Map<string, string[]>;
}

/**
 * Summarises a silent-acquire failure for logging. MSAL throws AuthError subclasses
 * (e.g. InteractionRequiredAuthError) whose errorCode, subError and correlationId pin
 * the cause, such as invalid_grant from the token endpoint or interaction_required.
 * The log formatter only emits `message`, so the codes are folded into the string here.
 */
export function describeAuthError(error: unknown): string {
  if (error instanceof AuthError) {
    const suberror = error.subError ? ` / ${error.subError}` : '';
    return `${error.errorCode}${suberror} (correlationId: ${error.correlationId || 'none'}): ${error.errorMessage}`;
  }
  return (error as Error).message;
}

/**
 * Hint for a silent refresh that failed while the cache still holds duplicates nothing
 * could rank.
 *
 * The duplicate is logged already, but a stuck user reads `verify login`, not the log. And
 * the obvious move - log in again - is the one that cannot help: it adds a token next to
 * the stale one, which still sorts first. Only logout clears it, by deleting the cache
 * file, and nothing says so anywhere (issue #648).
 */
export function duplicateRefreshTokenHint(
  account: AccountInfo | null | undefined,
  unresolvedAccounts: ReadonlySet<string>
): string | null {
  if (!account || !unresolvedAccounts.has(account.homeAccountId)) {
    return null;
  }
  return (
    'The auth cache holds more than one refresh token for this account and nothing indicates ' +
    'which is current, so a stale one may be winning. Logging in again will not clear it - run ' +
    'logout first, then log in.'
  );
}

/** Home tenant id shared by all personal Microsoft accounts (MSA). */
const MSA_HOME_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad';

/**
 * Builds a remediation hint when a personal Microsoft account's refresh token is
 * rejected on the default 'common' authority. As of June 2026 the token endpoint
 * returns invalid_grant for MSA refresh tokens issued via /common, while the
 * same login via /consumers refreshes fine - so the fix is a config change plus
 * one re-login, which a generic "token may have expired" message does not
 * convey. Returns null when the failure does not match that signature.
 */
export function consumersAuthorityHint(
  error: unknown,
  account: AccountInfo | null | undefined,
  authority: string | undefined
): string | null {
  if (
    error instanceof AuthError &&
    error.errorCode === 'invalid_grant' &&
    account?.tenantId === MSA_HOME_TENANT_ID &&
    (!authority || /\/common\/?$/i.test(authority))
  ) {
    return (
      `This looks like a known issue (June 2026) where Microsoft rejects refresh tokens ` +
      `issued to personal accounts via the default 'common' authority. If this server is ` +
      `used only with personal accounts, set MS365_MCP_TENANT_ID=consumers and re-login ` +
      `with: --login`
    );
  }
  return null;
}

class AuthManager {
  private config: Configuration;
  private scopes: string[];
  private msalApp: PublicClientApplication;
  private accessToken: string | null;
  private tokenExpiry: number | null;
  private oauthToken: string | null;
  private isOAuthMode: boolean;
  private selectedAccountId: string | null;
  private useInteractiveAuth: boolean;
  private expectedUsername: string | null;
  private expectedHomeAccountId: string | null;
  private storage: TokenCacheStorage;
  /**
   * A sign-in this process could not confirm reached the cache, plus which account it was
   * about - with several cached, one account's failure must not answer for another (#648).
   */
  private loginPersistence: { homeAccountId: string; message: string } | null;
  private appClient: AppTokenClient | null = null;
  private appSecrets: AppSecrets | null = null;
  /** --account-allowed-scopes: keyed by lowercased email or homeAccountId. */
  private accountAllowedScopes: Map<string, string[]> | null = null;

  constructor(
    config: Configuration,
    scopes: string[] = [],
    expectedAccount?: ExpectedAccountOptions,
    storage?: TokenCacheStorage
  ) {
    logger.info(`And scopes are ${scopes.join(', ')}`, scopes);
    this.scopes = scopes;
    this.storage = storage ?? new DefaultTokenCacheStorage();
    // Register a cache plugin so MSAL reloads the newest persisted cache before every access
    // and persists rotations, keeping concurrent stdio processes coherent (issue #545).
    this.config = {
      ...config,
      cache: {
        ...config.cache,
        cachePlugin: buildDiskCoherencyCachePlugin(this.storage),
      },
    };
    this.msalApp = new PublicClientApplication(this.config);
    this.accessToken = null;
    this.tokenExpiry = null;
    this.selectedAccountId = null;
    this.useInteractiveAuth = false;
    this.loginPersistence = null;
    this.expectedUsername = this.normalizeExpectedUsername(expectedAccount?.expectedUsername);
    this.expectedHomeAccountId = this.normalizeExpectedHomeAccountId(
      expectedAccount?.expectedHomeAccountId
    );

    // An empty MS365_MCP_OAUTH_TOKEN counts as unset
    this.oauthToken = process.env.MS365_MCP_OAUTH_TOKEN || null;
    this.isOAuthMode = this.oauthToken !== null;
  }

  /**
   * Creates an AuthManager instance with secrets loaded from the configured provider.
   * Uses Key Vault if MS365_MCP_KEYVAULT_URL is set, otherwise environment variables.
   */
  static async create(
    scopes: string[] = [],
    expectedAccount?: ExpectedAccountOptions,
    options: AuthManagerCreateOptions = {}
  ): Promise<AuthManager> {
    const managedIdentity = Boolean(options.appMode) && usesManagedIdentity();
    const secrets = managedIdentity ? managedIdentitySecrets() : await getSecrets();
    // The public client is never used in app mode, but a managed identity on a cloud with
    // no built-in app (GCC High) still needs some client id to construct it
    const config = createMsalConfig(
      managedIdentity && !secrets.clientId
        ? { ...secrets, clientId: '00000000-0000-0000-0000-000000000000' }
        : secrets
    );
    const storage =
      options.storage ??
      (await createTokenCacheStorage({ allowCommandStorage: false, logProvider: true }));
    const authManager = new AuthManager(config, scopes, expectedAccount, storage);
    authManager.setAccountAllowedScopes(options.accountAllowedScopes);
    if (options.appMode) {
      authManager.appClient = new AppTokenClient(secrets);
      authManager.appSecrets = secrets;
    }
    return authManager;
  }

  isAppMode(): boolean {
    return this.appClient !== null;
  }

  /**
   * Sets each named account's scope ceiling (--account-allowed-scopes). One server can then
   * hold accounts that consented to different scopes: a personal account next to a work
   * account signed in with work-only scopes such as Mail.Read.Shared, which Microsoft
   * refuses for personal accounts. Accounts not named keep the server's scopes.
   */
  setAccountAllowedScopes(allowances: Map<string, string[]> | undefined): void {
    this.accountAllowedScopes = allowances && allowances.size > 0 ? allowances : null;
    this.accessToken = null;
    this.tokenExpiry = null;
  }

  /** The account's own entry, else the `*` entry for accounts not named, else none. */
  private accountAllowance(account: AccountInfo): string[] | null {
    if (!this.accountAllowedScopes) return null;
    const byName = account.username
      ? this.accountAllowedScopes.get(account.username.toLowerCase())
      : undefined;
    return (
      byName ??
      this.accountAllowedScopes.get(account.homeAccountId.toLowerCase()) ??
      this.accountAllowedScopes.get(ANY_OTHER_ACCOUNT) ??
      null
    );
  }

  /**
   * The scopes this account may request: all of the server's unless it has a ceiling. A
   * ceiling can step a server scope down (Mail.Read under a server's Mail.ReadWrite), never up.
   */
  scopesForAccount(account: AccountInfo): string[] {
    const allowance = this.accountAllowance(account);
    if (!allowance) return this.scopes;
    const allowed = new Set(collapseScopeHierarchy(allowance));
    const kept = this.scopes.filter((scope) => allowed.has(scope));
    // Only scopes the entry names itself, so no made-up scope from the hierarchy is requested
    const server = new Set(collapseScopeHierarchy(this.scopes));
    const keptCovers = new Set(collapseScopeHierarchy(kept));
    const lowered = allowance.filter((scope) => server.has(scope) && !keptCovers.has(scope));
    const steppedDown = lowered.filter(
      (scope) =>
        !lowered.some((other) => other !== scope && collapseScopeHierarchy([other]).includes(scope))
    );
    return [...kept, ...steppedDown];
  }

  /**
   * What a silent request for this account asks for. An account whose ceiling leaves none of
   * the server's scopes is refused here rather than sent to MSAL with an empty list.
   */
  private silentScopesFor(account: AccountInfo): string[] {
    const scopes = this.scopesForAccount(account);
    if (scopes.length === 0 && this.scopes.length > 0) {
      throw new Error(
        `Account '${this.describeAccount(account)}' is allowed none of the scopes this server requests (${ACCOUNT_ALLOWED_SCOPES_SOURCE}).`
      );
    }
    return scopes;
  }

  /**
   * The scopes a tool needs that this account's ceiling leaves out, or [] when the account
   * has no ceiling or one of the tool's scope groups fits it. Only groups the server itself
   * requests count, so an alternative this server never asks for is not held against the
   * account.
   */
  missingScopesForAccount(account: AccountInfo, scopeGroups: string[][]): string[] {
    if (!this.accountAllowance(account) || scopeGroups.length === 0) return [];
    const server = new Set(collapseScopeHierarchy(this.scopes));
    const requestable = scopeGroups.filter((group) => group.every((scope) => server.has(scope)));
    if (requestable.length === 0) return [];
    const allowed = new Set(collapseScopeHierarchy(this.scopesForAccount(account)));
    let closest: string[] | undefined;
    for (const group of requestable) {
      const missing = group.filter((scope) => !allowed.has(scope));
      if (missing.length === 0) return [];
      if (!closest || missing.length < closest.length) closest = missing;
    }
    return closest ?? [];
  }

  /** The secrets app mode was set up with, so the server does not load them a second way. */
  getAppSecrets(): AppSecrets | null {
    return this.appSecrets;
  }

  async loadTokenCache(): Promise<void> {
    try {
      const cacheRaw = await this.storage.load('token-cache');
      if (cacheRaw) {
        const tokenCache = this.msalApp.getTokenCache();
        const pruned = pruneDuplicateRefreshTokens(unwrapCache(cacheRaw).data, tokenCache);
        tokenCache.deserialize(pruned.data);
        dropFromKVStore(tokenCache, pruned.dropped);
      }

      // Load selected account
      await this.loadSelectedAccount();
    } catch (error) {
      logger.error(`Error loading token cache: ${(error as Error).message}`);
      if (this.storage.failClosed) {
        throw error;
      }
    }
  }

  private async loadSelectedAccount(): Promise<void> {
    try {
      const selectedAccountRaw = await this.storage.load('selected-account');
      if (selectedAccountRaw) {
        const parsed = JSON.parse(unwrapCache(selectedAccountRaw).data);
        this.selectedAccountId = parsed.accountId;
        logger.info(`Loaded selected account: ${this.selectedAccountId}`);
      }
    } catch (error) {
      logger.error(`Error loading selected account: ${(error as Error).message}`);
      if (this.storage.failClosed) {
        throw error;
      }
    }
  }

  private async saveSelectedAccount(): Promise<void> {
    try {
      const stamped = wrapCache(JSON.stringify({ accountId: this.selectedAccountId }));
      await this.storage.save('selected-account', stamped);
    } catch (error) {
      logger.error(`Error saving selected account: ${(error as Error).message}`);
      if (this.storage.failClosed) {
        throw error;
      }
    }
  }

  private normalizeExpectedUsername(value?: string): string | null {
    if (value === undefined) {
      return null;
    }
    const trimmed = value.trim();
    if (trimmed === '') {
      throw new Error('Expected Microsoft account username was provided but is empty.');
    }
    return trimmed.toLowerCase();
  }

  private normalizeExpectedHomeAccountId(value?: string): string | null {
    if (value === undefined) {
      return null;
    }
    const trimmed = value.trim();
    if (trimmed === '') {
      throw new Error('Expected Microsoft account homeAccountId was provided but is empty.');
    }
    return trimmed;
  }

  hasExpectedAccount(): boolean {
    return this.expectedUsername !== null || this.expectedHomeAccountId !== null;
  }

  private expectedAccountLabel(): string {
    const parts: string[] = [];
    if (this.expectedUsername) {
      parts.push(`username ${this.expectedUsername}`);
    }
    if (this.expectedHomeAccountId) {
      parts.push(`homeAccountId ${this.expectedHomeAccountId}`);
    }
    return parts.join(' and ');
  }

  private describeAccount(account: AccountInfo | null | undefined): string {
    return account?.username || account?.name || 'unknown';
  }

  private describeCachedAccounts(accounts: AccountInfo[]): string {
    if (accounts.length === 0) {
      return 'none';
    }
    return accounts.map((account) => this.describeAccount(account)).join(', ');
  }

  private accountMatchesExpected(account: AccountInfo | null | undefined): boolean {
    if (!this.hasExpectedAccount() || !account) {
      return !this.hasExpectedAccount();
    }
    if (this.expectedUsername && account.username?.toLowerCase() !== this.expectedUsername) {
      return false;
    }
    if (this.expectedHomeAccountId && account.homeAccountId !== this.expectedHomeAccountId) {
      return false;
    }
    return true;
  }

  private buildExpectedAccountMissingError(accounts: AccountInfo[]): Error {
    return new Error(
      `Expected Microsoft account '${this.expectedAccountLabel()}' not found in token cache. ` +
        `Cached accounts: ${this.describeCachedAccounts(accounts)}. ` +
        'Run --login after configuring the expected account, or use --select-account to recover.'
    );
  }

  private resolveExpectedAccountFromAccounts(accounts: AccountInfo[]): AccountInfo {
    if (!this.hasExpectedAccount()) {
      throw new Error('No expected Microsoft account is configured.');
    }

    const usernameMatch = this.expectedUsername
      ? accounts.find((account) => account.username?.toLowerCase() === this.expectedUsername)
      : undefined;
    const homeAccountIdMatch = this.expectedHomeAccountId
      ? accounts.find((account) => account.homeAccountId === this.expectedHomeAccountId)
      : undefined;

    if (this.expectedUsername && this.expectedHomeAccountId) {
      if (!usernameMatch || !homeAccountIdMatch) {
        throw this.buildExpectedAccountMissingError(accounts);
      }
      if (usernameMatch.homeAccountId !== homeAccountIdMatch.homeAccountId) {
        throw new Error(
          `Expected Microsoft account pins conflict: username ${this.expectedUsername} matched ` +
            `${this.describeAccount(usernameMatch)}, but homeAccountId ${this.expectedHomeAccountId} matched ` +
            `${this.describeAccount(homeAccountIdMatch)}.`
        );
      }
      return usernameMatch;
    }

    const expectedAccount = usernameMatch ?? homeAccountIdMatch;
    if (!expectedAccount) {
      throw this.buildExpectedAccountMissingError(accounts);
    }
    return expectedAccount;
  }

  async assertExpectedAccountAvailable(): Promise<void> {
    if (!this.hasExpectedAccount()) {
      return;
    }
    const accounts = await this.msalApp.getTokenCache().getAllAccounts();
    this.resolveExpectedAccountFromAccounts(accounts);
  }

  private async rejectUnexpectedLoginAccount(
    account: AccountInfo | null | undefined
  ): Promise<void> {
    if (!this.hasExpectedAccount()) {
      return;
    }

    if (this.accountMatchesExpected(account)) {
      return;
    }

    this.accessToken = null;
    this.tokenExpiry = null;

    if (account) {
      // The cache plugin (afterCacheAccess) persists during the acquire call, so a mismatched
      // account's tokens are already on disk by the time we get here. removeAccount triggers the
      // plugin again to persist the removal - but if it fails we must NOT claim the login was not
      // persisted, because the rejected account's tokens remain in the shared cache. Surface that
      // loudly and actionably instead of swallowing it (issue #545 hardening).
      try {
        await this.msalApp.getTokenCache().removeAccount(account);
      } catch (error) {
        logger.error(`Failed to remove unexpected account from cache: ${(error as Error).message}`);
        throw new Error(
          `Authenticated Microsoft account '${this.describeAccount(account)}' does not match expected ` +
            `Microsoft account '${this.expectedAccountLabel()}', and it could not be removed from the ` +
            `token cache (${(error as Error).message}). Its tokens may remain persisted - run --logout ` +
            `to clear the cache, then re-login.`
        );
      }
      throw new Error(
        `Authenticated Microsoft account '${this.describeAccount(account)}' does not match expected Microsoft account '${this.expectedAccountLabel()}'. Login was not persisted.`
      );
    }

    throw new Error(
      `Microsoft login did not return an account. Expected Microsoft account '${this.expectedAccountLabel()}'. Login was not persisted.`
    );
  }

  private async readPersistedRefreshTokens(
    homeAccountId: string
  ): Promise<Set<string> | undefined> {
    const cacheRaw = await this.storage.load('token-cache');
    return cacheRaw
      ? persistedRefreshTokens(unwrapCache(cacheRaw).data, homeAccountId)
      : new Set<string>();
  }

  /**
   * The cache as it stood before a sign-in, so the check afterwards can tell a write that
   * never happened from one a sibling overwrote. The account is not known until the sign-in
   * returns, so keep the whole blob and filter later. Best-effort.
   */
  private async snapshotPersistedCache(): Promise<string | undefined> {
    try {
      const cacheRaw = await this.storage.load('token-cache');
      return cacheRaw ? unwrapCache(cacheRaw).data : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Records why a sign-in could not be confirmed, then throws.
   *
   * The message has to outlive the throw. On the MCP `login` path the tool has already
   * returned - it resolves as soon as there is a device code to show - so this rejection
   * has nowhere to go, and `verify login` is where the user looks next. Clearing the
   * in-memory token stops that check from answering out of memory and calling it a
   * success (issue #648).
   */
  private failLoginPersistence(account: AccountInfo, reason: string): never {
    const message = `Signed in as '${this.describeAccount(account)}', but ${reason}`;
    this.loginPersistence = { homeAccountId: account.homeAccountId, message };
    this.accessToken = null;
    this.tokenExpiry = null;
    logger.error(message);
    throw new Error(message);
  }

  /** Refresh token secrets MSAL holds for an account right now, before anything reloads. */
  private inMemoryRefreshTokens(homeAccountId: string): Set<string> {
    const secrets = new Set<string>();
    const cache = this.msalApp.getTokenCache() as {
      getKVStore?: () => Record<string, unknown>;
    };
    // Absent on a stubbed cache, and on any MSAL that stops exposing it. Returning
    // nothing turns the check below into a no-op rather than a false alarm.
    const store = cache.getKVStore?.();
    if (!store) return secrets;

    for (const entity of Object.values(store)) {
      if (typeof entity !== 'object' || entity === null) continue;
      const credential = entity as {
        credentialType?: string;
        homeAccountId?: string;
        secret?: string;
      };
      if (credential.credentialType !== 'RefreshToken') continue;
      if (credential.homeAccountId !== homeAccountId) continue;
      if (credential.secret) secrets.add(credential.secret);
    }
    return secrets;
  }

  /**
   * Confirms the refresh token MSAL just issued actually reached the cache.
   *
   * Persistence is best-effort by design: DefaultTokenCacheStorage is not fail-closed, so
   * afterCacheAccess swallows a refused or failed write and the sign-in still reports
   * success. The account then works for exactly one access token lifetime - the one held
   * in memory - and every silent refresh afterwards falls back to whatever stale token is
   * still on disk. Nothing surfaces that until it has been happening for weeks, by which
   * point the stale token has aged past Entra's 90-day inactivity limit and the account is
   * dead (issue #648). Cheaper to read the cache back once than to debug that later.
   *
   * `before` is the cache ahead of the sign-in. Demanding the issued token on disk is right
   * until you remember the cache is last-writer-wins, not locked (issue #545): a sibling
   * mid-refresh can rotate the same credential just after this one saved. That leaves a
   * live token that isn't ours, which is a working account. The failure is a write that
   * left no trace at all.
   */
  private async assertLoginPersisted(
    account: AccountInfo | null | undefined,
    before: string | undefined
  ): Promise<void> {
    // A new attempt supersedes whatever the last one concluded.
    this.loginPersistence = null;
    if (!account) return;

    // Everything MSAL holds for the account, which after a cache reload is the disk
    // contents plus whatever this sign-in just added. The whole set has to survive the
    // write: checking that *some* of it did would be satisfied by the very stale token
    // this exists to catch, since that one is already on disk.
    const issued = this.inMemoryRefreshTokens(account.homeAccountId);
    if (issued.size === 0) return;

    let persisted: Set<string> | undefined;
    try {
      persisted = await this.readPersistedRefreshTokens(account.homeAccountId);
      if (persisted && ![...issued].every((secret) => persisted!.has(secret))) {
        // The cache is last-writer-wins across processes rather than locked (issue #545),
        // so this read can land between a sibling's save and its own reload. One more look
        // is cheaper than telling someone a good sign-in was lost.
        await delay(PERSISTENCE_RECHECK_MS);
        persisted = await this.readPersistedRefreshTokens(account.homeAccountId);
      }
    } catch (error) {
      this.failLoginPersistence(
        account,
        `the auth cache could not be read back (${(error as Error).message}), so the sign-in cannot ` +
          `be confirmed as saved. It would stop working when this access token expires. Fix the cache ` +
          `location, then log in again.`
      );
    }

    if (persisted === undefined) {
      this.failLoginPersistence(
        account,
        `the auth cache did not read back as a usable cache, so the sign-in cannot be confirmed as ` +
          `saved. It would stop working when this access token expires. Check the log for ` +
          `'Not persisting token-cache'.`
      );
    }

    if (![...issued].every((secret) => persisted.has(secret))) {
      // A secret that is on disk now and wasn't before: someone else wrote a fresh
      // credential, so the account still works. Has to be an *addition* - a set that merely
      // differs proves nothing, since a sibling that only pruned a duplicate changes the
      // set without writing, and the survivor could be the stale token we're hunting.
      // No snapshot is not an escape hatch either.
      const beforeSecrets =
        before === undefined ? undefined : persistedRefreshTokens(before, account.homeAccountId);
      const supersededByAnotherProcess =
        beforeSecrets !== undefined && [...persisted].some((secret) => !beforeSecrets.has(secret));

      if (!supersededByAnotherProcess) {
        this.failLoginPersistence(
          account,
          `the refresh token was not written to the auth cache, so access would stop working when this ` +
            `access token expires. The log says why - look for 'Not persisting token-cache' or ` +
            `'Error saving token cache'.`
        );
      }

      logger.warn(
        `Another process rewrote the auth cache for '${this.describeAccount(account)}' during sign-in. ` +
          `The refresh token on disk is not the one just issued, but it was not there before this ` +
          `sign-in either, so something wrote a live credential and the sign-in counts as saved ` +
          `(issue #545).`
      );
    }

    if (persisted.size > 1) {
      logger.warn(
        `The auth cache holds ${persisted.size} refresh tokens for '${this.describeAccount(account)}'. ` +
          `MSAL spends whichever it finds first, so a stale one can win (issue #648). Log out and sign ` +
          `in again if silent refresh starts failing.`
      );
    }
  }

  async setOAuthToken(token: string): Promise<void> {
    this.oauthToken = token;
    this.isOAuthMode = true;
  }

  async getToken(forceRefresh = false): Promise<string | null> {
    if (this.appClient) {
      return this.appClient.getToken();
    }

    if (this.isOAuthMode && this.oauthToken) {
      return this.oauthToken;
    }

    if (this.accessToken && this.tokenExpiry && this.tokenExpiry > Date.now() && !forceRefresh) {
      return this.accessToken;
    }

    const currentAccount = await this.getCurrentAccount();

    if (currentAccount) {
      const silentRequest = {
        account: currentAccount,
        scopes: this.silentScopesFor(currentAccount),
      };

      try {
        const response = await this.msalApp.acquireTokenSilent(silentRequest);
        this.accessToken = response.accessToken;
        this.tokenExpiry = response.expiresOn ? new Date(response.expiresOn).getTime() : null;
        // Persistence is owned by the cache plugin (afterCacheAccess): when MSAL rotates the
        // refresh token it reloads-then-saves under the coherency protocol. A manual save here
        // would serialize the in-memory cache without the reload-before-write step and could
        // clobber a newer rotation a sibling process wrote in the meantime (issue #545).
        return this.accessToken;
      } catch (error) {
        // Duplicate hint second: the authority one explains the rejection, this one explains
        // why logging in again won't stick
        const hint =
          [
            consumersAuthorityHint(error, currentAccount, this.config.auth.authority),
            duplicateRefreshTokenHint(currentAccount, unresolvedDuplicateAccounts),
          ]
            .filter(Boolean)
            .join(' ') || null;
        logger.error(
          `Silent token acquisition failed: ${describeAuthError(error)}${hint ? ` ${hint}` : ''}`
        );
        throw new Error(
          hint ? `Silent token acquisition failed. ${hint}` : 'Silent token acquisition failed'
        );
      }
    }

    throw new Error('No valid token found');
  }

  async getCurrentAccount(): Promise<AccountInfo | null> {
    const accounts = await this.msalApp.getTokenCache().getAllAccounts();

    if (this.hasExpectedAccount()) {
      return this.resolveExpectedAccountFromAccounts(accounts);
    }

    if (accounts.length === 0) {
      return null;
    }

    // If a specific account is selected, find it
    if (this.selectedAccountId) {
      const selectedAccount = accounts.find(
        (account: AccountInfo) => account.homeAccountId === this.selectedAccountId
      );
      if (selectedAccount) {
        return selectedAccount;
      }
      logger.warn(
        `Selected account ${this.selectedAccountId} not found, falling back to first account`
      );
    }

    // Fall back to first account (backward compatibility)
    return accounts[0];
  }

  async acquireTokenByDeviceCode(hack?: (message: string) => void): Promise<string | null> {
    const deviceCodeRequest = {
      scopes: this.scopes,
      deviceCodeCallback: (response: { message: string }) => {
        const text = ['\n', response.message, '\n'].join('');
        if (hack) {
          hack(text + 'After login run the "verify login" command');
        } else {
          console.log(text);
        }
        logger.info('Device code login initiated');
      },
    };

    try {
      logger.info('Requesting device code...');
      logger.info(`Requesting scopes: ${this.scopes.join(', ')}`);
      const before = await this.snapshotPersistedCache();
      const response = await this.msalApp.acquireTokenByDeviceCode(deviceCodeRequest);
      logger.info(`Granted scopes: ${response?.scopes?.join(', ') || 'none'}`);
      logger.info('Device code login successful');
      this.accessToken = response?.accessToken || null;
      this.tokenExpiry = response?.expiresOn ? new Date(response.expiresOn).getTime() : null;
      await this.rejectUnexpectedLoginAccount(response?.account);
      await this.assertLoginPersisted(response?.account, before);

      // Set the newly authenticated account as selected if no account is currently selected
      if (!this.selectedAccountId && response?.account) {
        this.selectedAccountId = response.account.homeAccountId;
        await this.saveSelectedAccount();
        logger.info(`Auto-selected new account: ${response.account.username}`);
      }

      // MSAL persisted the new tokens via the cache plugin (afterCacheAccess) during the
      // acquire call; no manual save needed (issue #545).
      return this.accessToken;
    } catch (error) {
      logger.error(`Error in device code flow: ${(error as Error).message}`);
      throw error;
    }
  }

  setUseInteractiveAuth(value: boolean): void {
    this.useInteractiveAuth = value;
  }

  getUseInteractiveAuth(): boolean {
    return this.useInteractiveAuth;
  }

  async acquireTokenInteractive(hack?: (message: string) => void): Promise<string | null> {
    const open = (await import('open')).default;

    const interactiveRequest = {
      scopes: this.scopes,
      openBrowser: async (url: string) => {
        const message = 'Opening browser for Microsoft sign-in...';
        if (hack) {
          hack(message);
        }
        logger.info(message);
        await open(url);
      },
      successTemplate:
        '<h1>Authentication successful!</h1><p>You can close this window and return to your application.</p>',
      errorTemplate: '<h1>Authentication failed</h1><p>Something went wrong. Please try again.</p>',
    };

    try {
      logger.info('Requesting interactive browser login...');
      logger.info(`Requesting scopes: ${this.scopes.join(', ')}`);
      const before = await this.snapshotPersistedCache();
      const response = await this.msalApp.acquireTokenInteractive(interactiveRequest);
      logger.info(`Granted scopes: ${response?.scopes?.join(', ') || 'none'}`);
      logger.info('Interactive browser login successful');
      this.accessToken = response?.accessToken || null;
      this.tokenExpiry = response?.expiresOn ? new Date(response.expiresOn).getTime() : null;
      await this.rejectUnexpectedLoginAccount(response?.account);
      await this.assertLoginPersisted(response?.account, before);

      // Set the newly authenticated account as selected if no account is currently selected
      if (!this.selectedAccountId && response?.account) {
        this.selectedAccountId = response.account.homeAccountId;
        await this.saveSelectedAccount();
        logger.info(`Auto-selected new account: ${response.account.username}`);
      }

      // MSAL persisted the new tokens via the cache plugin (afterCacheAccess) during the
      // acquire call; no manual save needed (issue #545).
      return this.accessToken;
    } catch (error) {
      logger.error(`Error in interactive browser flow: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * Whether the recorded failure is about the account this check would test.
   *
   * An explicit selection is the only thing that says "not asking about that sign-in".
   * Resolving the account is not: a failed sign-in never reaches the auto-select and its
   * account is usually missing from the cache anyway, so getCurrentAccount falls back to
   * whichever is first and gives the neighbour a clean bill of health (issue #648).
   */
  private loginPersistenceAppliesToCurrentAccount(): boolean {
    if (!this.loginPersistence) return false;
    return (
      this.selectedAccountId === null ||
      this.selectedAccountId === this.loginPersistence.homeAccountId
    );
  }

  async testLogin(): Promise<LoginTestResult> {
    if (this.appClient) {
      return this.testAppLogin(this.appClient);
    }
    try {
      logger.info('Testing login...');
      // A sign-in whose tokens never reached the cache reports its failure here: on the
      // MCP login path the tool had already returned by the time that was known, and this
      // is where the user is told to look next (issue #648).
      if (this.loginPersistence && this.loginPersistenceAppliesToCurrentAccount()) {
        logger.error(`Login test failed - ${this.loginPersistence.message}`);
        return { success: false, message: this.loginPersistence.message };
      }

      const token = await this.getToken();

      if (!token) {
        logger.error('Login test failed - no token received');
        return {
          success: false,
          message: 'Login failed - no token received',
        };
      }

      logger.info('Token retrieved successfully, testing Graph API access...');

      try {
        const secrets = await getSecrets();
        const response = await fetch(`${getGraphBaseUrl(secrets.cloudType)}/v1.0/me`, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

        if (response.ok) {
          const userData = await response.json();
          logger.info('Graph API user data fetch successful');
          return {
            success: true,
            message: 'Login successful',
            userData: {
              displayName: userData.displayName,
              userPrincipalName: userData.userPrincipalName,
            },
          };
        } else {
          const errorText = await response.text();
          logger.error(
            `Graph API user data fetch failed: ${response.status} ${describeText(errorText)}`
          );
          return {
            success: false,
            message: `Login successful but Graph API access failed: ${response.status}`,
          };
        }
      } catch (graphError) {
        logger.error(`Error fetching user data: ${(graphError as Error).message}`);
        return {
          success: false,
          message: `Login successful but Graph API access failed: ${(graphError as Error).message}`,
        };
      }
    } catch (error) {
      logger.error(`Login test failed: ${(error as Error).message}`);
      return {
        success: false,
        message: `Login failed: ${(error as Error).message}`,
      };
    }
  }

  // No /me for an app token: report the roles claim instead. It is empty for an app that only
  // has Exchange RBAC for Applications grants, so an empty one is a hint, not a failure.
  private async testAppLogin(appClient: AppTokenClient): Promise<LoginTestResult> {
    try {
      const appData = describeAppToken(await appClient.getToken());
      const message =
        appData.roles.length > 0
          ? 'App token acquired'
          : 'App token acquired, but it carries no Microsoft Entra application permissions. Fine if access comes only from Exchange RBAC for Applications; otherwise grant permissions and admin consent.';
      return { success: true, message, appData };
    } catch (error) {
      logger.error(`App token request failed: ${describeAuthError(error)}`);
      return { success: false, message: `App token request failed: ${(error as Error).message}` };
    }
  }

  async logout(): Promise<boolean> {
    try {
      const accounts = await this.msalApp.getTokenCache().getAllAccounts();
      for (const account of accounts) {
        await this.msalApp.getTokenCache().removeAccount(account);
      }
      this.accessToken = null;
      this.tokenExpiry = null;
      this.selectedAccountId = null;
      // Every account is gone, so the recorded failure goes with them (issue #648)
      this.loginPersistence = null;

      await this.storage.delete('token-cache');
      await this.storage.delete('selected-account');

      return true;
    } catch (error) {
      logger.error(`Error during logout: ${(error as Error).message}`);
      throw error;
    }
  }

  // Multi-account support methods
  async listAccounts(): Promise<AccountInfo[]> {
    return await this.msalApp.getTokenCache().getAllAccounts();
  }

  async selectAccount(identifier: string): Promise<boolean> {
    const account = await this.resolveAccount(identifier);
    if (this.hasExpectedAccount() && !this.accountMatchesExpected(account)) {
      throw new Error(
        `Account '${identifier}' does not match expected Microsoft account '${this.expectedAccountLabel()}'.`
      );
    }

    this.selectedAccountId = account.homeAccountId;
    await this.saveSelectedAccount();

    // Clear cached tokens to force refresh with new account
    this.accessToken = null;
    this.tokenExpiry = null;
    // Switching away retires the failure. Switching *to* it keeps it, which is the whole
    // point of tracking which account it was about
    if (this.loginPersistence && this.loginPersistence.homeAccountId !== account.homeAccountId) {
      this.loginPersistence = null;
    }

    logger.info(`Selected account: ${account.username} (${account.homeAccountId})`);
    return true;
  }

  async removeAccount(identifier: string): Promise<boolean> {
    const account = await this.resolveAccount(identifier);

    try {
      await this.msalApp.getTokenCache().removeAccount(account);

      // Keyed on the removed account, not the selected one - a failed sign-in never got as
      // far as auto-selecting itself, so the selection says nothing here (issue #648)
      if (this.loginPersistence?.homeAccountId === account.homeAccountId) {
        this.loginPersistence = null;
      }

      // If this was the selected account, clear the selection
      if (this.selectedAccountId === account.homeAccountId) {
        this.selectedAccountId = null;
        await this.saveSelectedAccount();
        this.accessToken = null;
        this.tokenExpiry = null;
      }

      logger.info(`Removed account: ${account.username} (${account.homeAccountId})`);
      return true;
    } catch (error) {
      logger.error(`Failed to remove account ${identifier}: ${(error as Error).message}`);
      return false;
    }
  }

  getSelectedAccountId(): string | null {
    return this.selectedAccountId;
  }

  /**
   * Returns true if auth is in OAuth/HTTP mode (token supplied via env or setOAuthToken).
   * In this mode, account resolution should be skipped — the request context drives token selection.
   */
  isOAuthModeEnabled(): boolean {
    return this.isOAuthMode;
  }

  /**
   * Resolves an account by identifier (email or homeAccountId).
   * Resolution: username match (case-insensitive) → homeAccountId match → throw.
   */
  async resolveAccount(identifier: string): Promise<AccountInfo> {
    const accounts = await this.msalApp.getTokenCache().getAllAccounts();

    if (accounts.length === 0) {
      throw new Error('No accounts found. Please login first.');
    }

    const lowerIdentifier = identifier.toLowerCase();

    // Try username (email) match first
    let account =
      accounts.find((a: AccountInfo) => a.username?.toLowerCase() === lowerIdentifier) ?? null;

    // Fall back to homeAccountId match
    if (!account) {
      account = accounts.find((a: AccountInfo) => a.homeAccountId === identifier) ?? null;
    }

    if (!account) {
      const availableAccounts = accounts
        .map((a: AccountInfo) => a.username || a.name || 'unknown')
        .join(', ');
      throw new Error(
        `Account '${identifier}' not found. Available accounts: ${availableAccounts}`
      );
    }

    return account;
  }

  /**
   * Returns true if the MSAL cache contains more than one account.
   * Used to decide whether to inject the `account` parameter into tool schemas.
   */
  async isMultiAccount(): Promise<boolean> {
    if (this.appClient || this.hasExpectedAccount()) {
      return false;
    }
    const accounts = await this.msalApp.getTokenCache().getAllAccounts();
    return accounts.length > 1;
  }

  /**
   * Acquires a token for a specific account identified by username (email) or homeAccountId,
   * WITHOUT changing the persisted selectedAccountId.
   *
   * Resolution order:
   *  1. Exact match on username (case-insensitive)
   *  2. Exact match on homeAccountId
   *  3. If identifier is empty/undefined AND only 1 account exists → auto-select
   *  4. If identifier is empty/undefined AND multiple accounts → use selectedAccountId or throw
   *
   * The token is requested with the account's own scopes (see scopesForAccount). With
   * `scopeGroups` (a tool's alternative scope sets), an account whose ceiling fits none of
   * them is refused before any token is fetched, naming the scopes it lacks.
   *
   * @returns The access token string.
   */
  async getTokenForAccount(identifier?: string, scopeGroups?: string[][]): Promise<string> {
    if (this.appClient) {
      if (identifier) {
        throw new Error(
          `Cannot switch to account '${identifier}': the server is in app mode and has no signed-in accounts.`
        );
      }
      return this.appClient.getToken();
    }

    if (this.isOAuthMode && this.oauthToken) {
      // Refuse instead of silently returning the bearer's identity (discussion #467):
      // in OAuth mode the token comes from the connecting client and cannot be
      // switched to a cached MSAL account.
      if (identifier) {
        throw new Error(
          `Cannot switch to account '${identifier}': the server is in OAuth mode and always uses ` +
            `the identity of the supplied bearer token. Account switching requires stdio mode ` +
            `(or HTTP with --trust-proxy-auth).`
        );
      }
      return this.oauthToken;
    }

    let targetAccount: AccountInfo | null = null;

    if (this.hasExpectedAccount()) {
      const accounts = await this.msalApp.getTokenCache().getAllAccounts();
      targetAccount = this.resolveExpectedAccountFromAccounts(accounts);
      if (identifier) {
        const requestedAccount = await this.resolveAccount(identifier);
        if (requestedAccount.homeAccountId !== targetAccount.homeAccountId) {
          throw new Error(
            `Account '${identifier}' does not match expected Microsoft account '${this.expectedAccountLabel()}'.`
          );
        }
      }
    } else if (identifier) {
      // resolveAccount handles empty-cache check internally
      targetAccount = await this.resolveAccount(identifier);
    } else {
      const accounts = await this.msalApp.getTokenCache().getAllAccounts();

      if (accounts.length === 0) {
        throw new Error('No accounts found. Please login first.');
      }
      // No identifier provided
      if (accounts.length === 1) {
        targetAccount = accounts[0];
      } else {
        // Multiple accounts: resolve by explicit selectedAccountId only — never fall back to accounts[0].
        // getCurrentAccount() has backward-compat fallback to first account which is unsafe for multi-account routing.
        if (this.selectedAccountId) {
          targetAccount =
            accounts.find((a: AccountInfo) => a.homeAccountId === this.selectedAccountId) ?? null;
        }
        if (!targetAccount) {
          const availableAccounts = accounts
            .map((a: AccountInfo) => a.username || a.name || 'unknown')
            .join(', ');
          throw new Error(
            `Multiple accounts configured but no 'account' parameter provided and no default selected. ` +
              `Available accounts: ${availableAccounts}. ` +
              `Pass account="<email>" in your tool call or use select-account to set a default.`
          );
        }
      }
    }

    const missing = scopeGroups ? this.missingScopesForAccount(targetAccount, scopeGroups) : [];
    if (missing.length > 0) {
      throw new Error(
        `Account '${this.describeAccount(targetAccount)}' is not allowed ${missing.join(', ')}, ` +
          `which this tool needs: its scopes are limited by ${ACCOUNT_ALLOWED_SCOPES_SOURCE}. ` +
          `Use another account, or allow the scopes for this account and sign it in again with them.`
      );
    }

    const silentRequest = {
      account: targetAccount,
      scopes: this.silentScopesFor(targetAccount),
    };

    try {
      const response = await this.msalApp.acquireTokenSilent(silentRequest);
      // Persistence is owned by the cache plugin (afterCacheAccess); see getToken (issue #545).
      return response.accessToken;
    } catch (error) {
      const hint = consumersAuthorityHint(error, targetAccount, this.config.auth.authority);
      logger.error(
        `Silent token acquisition failed: ${describeAuthError(error)}${hint ? ` ${hint}` : ''}`
      );
      throw new Error(
        `Failed to acquire token for account '${targetAccount.username || targetAccount.name || 'unknown'}'. ` +
          (hint ?? 'The token may have expired. Please re-login with: --login')
      );
    }
  }
}

export default AuthManager;
export {
  type AuthManagerCreateOptions,
  type ExpectedAccountOptions,
  buildAllowedScopeDiagnostics,
  buildScopesFromEndpoints,
  buildScopeDiagnostics,
  collapseScopeHierarchy,
  getEndpointRequiredScopes,
  getEndpointScopeGroups,
  getMissingAllowedScopes,
  getMissingAllowedScopesForGroups,
  getTokenCachePath,
  getSelectedAccountPath,
  parseAllowedScopes,
  resolveAuthScopes,
  wrapCache,
  unwrapCache,
  pickNewest,
};

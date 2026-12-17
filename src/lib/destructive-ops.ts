/**
 * Shared classification of Graph operations as destructive vs read-only.
 * Lives in `src/lib/` so it can be imported by both `graph-tools.ts` (which
 * enforces the confirm gate at execution time) and `lib/tool-schema.ts`
 * (which surfaces the `confirm` parameter in discovery-mode schemas).
 */

/** Minimal subset of EndpointConfig needed to classify destructiveness. */
export interface DestructiveCheckConfig {
  readOnly?: boolean;
}

/**
 * A Graph operation is destructive when the HTTP method mutates server state.
 * POST endpoints flagged `readOnly` in endpoints.json (e.g. get-schedule,
 * find-meeting-times) are treated as non-destructive because they are queries
 * dressed as POST for body-based parameters.
 */
export function isDestructiveOperation(
  method: string,
  config: DestructiveCheckConfig | undefined
): boolean {
  const upper = method.toUpperCase();
  if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(upper)) return false;
  if (upper === 'POST' && config?.readOnly) return false;
  return true;
}

/** The server-wide write filters: --read-only and --no-delete. */
export interface ToolAccess {
  readOnly?: boolean;
  noDelete?: boolean;
}

/**
 * Whether --read-only and --no-delete leave an endpoint on the tool surface.
 * --no-delete drops every HTTP DELETE, and $batch since it can carry DELETE subrequests.
 */
export function isOperationAllowed(
  method: string,
  config: (DestructiveCheckConfig & { pathPattern?: string }) | undefined,
  access: ToolAccess
): boolean {
  const upper = method.toUpperCase();
  if (access.readOnly && upper !== 'GET' && !(upper === 'POST' && config?.readOnly)) return false;
  if (access.noDelete && (upper === 'DELETE' || config?.pathPattern === '/$batch')) return false;
  return true;
}

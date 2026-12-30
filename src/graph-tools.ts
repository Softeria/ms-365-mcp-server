import type {
  McpServer,
  Result,
  ServerContext,
  CallToolResult as SdkCallToolResult,
} from '@modelcontextprotocol/server';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { access } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { auditLog, getUserIdentityForAudit, type AuditEvent } from './audit-log.js';
import { deriveTargetResource, type AuditTargetResource } from './audit-target-resource.js';
import AuthManager, {
  getEndpointScopeGroups,
  getMissingAllowedScopesForGroups,
  isEndpointInScopeMode,
  parseAllowedScopes,
  scopeModeFor,
  type ScopeMode,
} from './auth.js';
import { api as betaApi } from './generated/client-beta.js';
import { api } from './generated/client.js';
import GraphClient, {
  getBlobMaxBytes,
  GraphApiError,
  isBlobOutputEnabled,
  type AcceptFallback,
} from './graph-client.js';
import { getAttachmentMinting } from './lib/attachment-minting.js';
import { MAX_UPLOAD_BYTES, uploadAttachment } from './lib/attachment-upload.js';
import { getUploadDirs, openUploadFile, type UploadFile } from './lib/upload-dirs.js';
import {
  buildAttachmentUrl,
  type DownloadProbe,
  isPlainGraphPath,
  isUnalteredGraphPath,
  TicketStoreFullError,
} from './lib/attachment-tickets.js';
import { buildBM25Index, scoreQuery, tokenize, type BM25Index } from './lib/bm25.js';
import {
  CONNECTOR_DEFINITION_BUDGET,
  DEFAULT_TOOL_DEFINITION_BUDGET,
  fitToolDefinitionToBudget,
  getToolDefinitionBudget,
  measureInputSchemaBytes,
  withServedInputSchema,
  type BudgetFitResult,
} from './lib/body-schema-budget.js';
import {
  isDestructiveOperation,
  isOperationAllowed,
  type ToolAccess,
} from './lib/destructive-ops.js';
import {
  CONFIRM_PARAM_DESCRIPTION,
  DEFAULT_MAX_PAGES,
  EXPAND_EXTENDED_PROPERTIES_PARAM_DESCRIPTION,
  getAcceptParamDescription,
  getAccountParamDescription,
  getFetchAllPagesParamDescription,
  getMaxPages,
  isFetchAllPagesApplicable,
  isSkiptokenApplicable,
  getDeltaTokenParamDescription,
  MEMBER_NAME_PARAM_DESCRIPTION,
  paginationAllowed,
  positiveIntFromEnv,
  SKIPTOKEN_PARAM_DESCRIPTION,
  getTimezoneParamDescription,
  IF_MATCH_PARAM_DESCRIPTION,
  type DeltaTokenConfig,
} from './lib/param-descriptions.js';
import { getDefaultTimezone } from './lib/default-timezone.js';
import { graphToolOutputSchema, structuredContentFromText } from './lib/output-schema.js';
import { describePathParam } from './lib/path-params.js';
import {
  findQueryParameter,
  missingQueryOption,
  queryParameterSchema,
  specQueryOptions,
  withSkiptoken,
} from './lib/query-parameter-schema.js';
import {
  anyFieldPresent,
  isTransportEnvelope,
  parseSelectFields,
  projectSelectedFields,
} from './lib/select-projection.js';
import { parseTeamsUrl } from './lib/teams-url-parser.js';
import {
  MAIL_TEXT_DEFAULT_MAX_RESPONSE_CHARS,
  MAIL_TEXT_DEFAULT_MAX_CHARS,
  MAIL_TEXT_DEFAULT_MAX_RECIPIENTS,
  MAIL_TEXT_MAX_INPUT_CHARS,
  MAIL_TEXT_MAX_RECIPIENTS,
  MAIL_TEXT_MAX_IDS,
  MAIL_TEXT_MAX_TOP,
  MAIL_TEXT_SELECT,
  PREFER_TEXT_BODY,
  oversizeError,
  toMailTextEntry,
  validateMailTextArgs,
  type GraphMessage,
  type MailTextEntry,
} from './lib/mail-text.js';
import { describeToolSchema, describeUtilityToolSchema } from './lib/tool-schema.js';
import {
  ACCEPT_VALUE_ERROR,
  ACCEPT_VALUE_MAX_LENGTH,
  ACCEPT_VALUE_PATTERN,
  isAcceptValue,
} from './lib/media-type.js';
import {
  restrictUserFieldQuery,
  restrictUserFieldUrl,
  shouldStripUserFieldExpand,
  stripUserFieldExpandFromUrl,
  targetsUserProfile,
  userFieldEnforcement,
} from './lib/user-field-policy.js';
import { bodyParamSchemas, buildFixedBody, type BodyParamConfig } from './lib/body-params.js';
import logger from './logger.js';
import {
  DRAFT_ATTACHMENT_FIELDS,
  mcpAppResultWithoutBody,
  mcpAppToolMeta,
  noteMcpAppTool,
  registerMcpAppViews,
  type McpAppBinding,
} from './mcp-apps.js';
import {
  describeError,
  describeShape,
  describeText,
  describeUrl,
  serializedSize,
} from './lib/log-safe.js';
import { getRequestTokens } from './request-context.js';
import { TOOL_CATEGORIES } from './tool-categories.js';

// Tools from every Graph API version share one registry. Each tool's version is carried
// by its endpoints.json config (apiVersion), so the generated clients stay version-agnostic
// and the runtime picks the URL prefix per request. v1.0 endpoints are unchanged.
export interface DiscoverySearchIndex {
  bm25: BM25Index;
  nameTokens: Map<string, Set<string>>;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface EndpointConfig {
  pathPattern: string;
  method: string;
  toolName: string;
  scopes?: string[] | string[][];
  workScopes?: string[] | string[][];
  appScopes?: string[] | string[][];
  apiVersion?: string; // Graph API version ('v1.0' default, or 'beta'). Selects spec + URL prefix.
  returnDownloadUrl?: boolean;
  supportsTimezone?: boolean;
  supportsExpandExtendedProperties?: boolean;
  supportsDraftAttachmentInventory?: boolean;
  llmTip?: string;
  // Replaces the Microsoft-supplied base description everywhere it is surfaced (tool
  // registration, BM25 discovery index, search-tools, get-tool-schema). Use when the
  // generated description leads with the wrong Graph operation. llmTip is still appended after.
  descriptionOverride?: string;
  skipEncoding?: string[]; // Parameter names that should NOT be URL-encoded (for function-style API calls)
  contentType?: string;
  acceptType?: string; // Custom Accept header for endpoints returning non-JSON content (e.g., text/vtt)
  supportsIfMatch?: boolean; // Adds an optional If-Match header when the generated operation omits it
  // Retry once with fallback.accept when Graph refuses acceptType with a 403 carrying
  // fallback.innerErrorCode. Applies whenever acceptType is what goes out (unset, or
  // echoed by the caller); an explicit, different Accept turns it off.
  acceptFallback?: AcceptFallback;
  // A file download. With MS365_MCP_BLOB_OUTPUT on, the tool answers a short JSON text block
  // plus an MCP blob resource (capped by MS365_MCP_BLOB_MAX_BYTES); it takes an optional fileName.
  blobOutput?: boolean;
  readOnly?: boolean; // When true, allow this endpoint in read-only mode even if method is not GET
  // false for a write that only adds (a draft, a sent message, an event). Sets the
  // destructiveHint only; the confirm gate still follows the HTTP method.
  destructive?: boolean;
  presets?: string[]; // Presets this endpoint belongs to (mail, outlook, personal, ...)
  // JSON Schema for the request body of an endpoint that Microsoft has NOT published
  // in its OpenAPI metadata. Consumed at generate time by bin/modules/simplified-openapi.mjs
  // to synthesize a typed requestBody (instead of a generic object), so the generated client
  // exposes a validated `body` param. Ignored for endpoints already present in the spec.
  requestBodySchema?: Record<string, unknown>;
  // Optional query params the spec leaves out, as name -> JSON Schema with a description
  // (includeIDs on OneNote page content). Added to the operation at generate time by
  // bin/modules/simplified-openapi.mjs, so the runtime sees them as generated params.
  extraQueryParams?: Record<string, Record<string, unknown>>;
  // The query parameters Graph really accepts here, when that is fewer than the generic OData
  // options the spec lists. Unset keeps every generated one. Keep skiptoken where the tool pages.
  queryParams?: string[];
  // Fields the response is trimmed to when the caller passes no select. Not sent to Graph.
  // The reply and forward drafts would otherwise return the whole quoted thread (#877).
  defaultSelect?: string;
  maxTop?: number; // Upper bound for $top, enforced in the schema
  nameFilter?: boolean; // Adds a `name` param that filters the returned members by displayName/email
  // Adds a `token` param that takes a delta tool's deltaLink back. true: Graph pages and resumes
  // with token=. "$deltatoken": it resumes with that and pages with $skiptoken (Outlook, To Do)
  deltaToken?: DeltaTokenConfig;
  // Sends $search as search= (no $), the form Graph documents here. Only that form takes *
  plainSearch?: boolean;
  // Sends Prefer: HonorNonIndexedQueriesWarningMayFailRandomly with a $filter or $orderby.
  // Without it Graph 400s a SharePoint list query on a column that has no index (#852)
  honorNonIndexedQueries?: boolean;
  mentionShorthand?: boolean; // Rewrites <at user-id="..."> in the message body into Graph mentions
  // Infers @odata.type (#microsoft.graph.fileAttachment / itemAttachment / referenceAttachment)
  // when omitted on polymorphic /attachments POST bodies (#abstract attachment base schema).
  inferAttachmentODataType?: boolean;
  // MCP Apps view (src/apps/<view>.html and .js) that hosts render for this tool's results
  // under --enable-mcp-apps. tools names the tools the view may call, by role; a role
  // reaches the view only when its tool is registered too.
  mcpApp?: McpAppBinding;
  // A second tool on a Graph operation that already has one, always sending this body.
  // It is a copy of the generated operation for pathPattern + method without the body
  // param, so the method, path, confirm gate and read-only handling stay the operation's
  // own. The generator skips these entries, so the spec keeps one operation per path and
  // method. delete-mail-message is move-mail-message with { destinationId: 'deleteditems' }.
  fixedBody?: Record<string, unknown>;
  // The leaves of fixedBody the caller fills, served as params of the tool. The caller fills no
  // other part of the body. For an alias that narrows an operation for scope or safety, such as
  // a search locked to one entity type, not for making a body easier to write.
  bodyParams?: Record<string, BodyParamConfig>;
  disabled?: boolean; // Left out of the generated clients, so never registered
}

const endpointsData = JSON.parse(
  readFileSync(path.join(__dirname, 'endpoints.json'), 'utf8')
) as EndpointConfig[];

// endpoints.json writes path params as {message-id}; the generated client as :messageId.
export function generatedPathFor(pathPattern: string): string {
  return pathPattern.replace(
    /\{([^}]+)\}/g,
    (_, name: string) => `:${name.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())}`
  );
}

// A fixedBody entry is not in the generated clients (the generator leaves it out), so it
// is copied here from the generated operation it shares. An entry whose operation is
// missing is reported and left out; test/delete-mail-message.test.ts checks that every
// entry in the shipped endpoints.json resolves.
export function deriveFixedBodyEndpoints(
  configs: EndpointConfig[],
  generated: { v1: typeof api.endpoints; beta: typeof betaApi.endpoints },
  report: (message: string) => void
): typeof api.endpoints {
  const derived: typeof api.endpoints = [];
  for (const e of configs) {
    if (!e.fixedBody || e.disabled) continue;
    const source = e.apiVersion === 'beta' ? generated.beta : generated.v1;
    const wantedPath = generatedPathFor(e.pathPattern);
    const base = source.find((t) => t.method === e.method.toLowerCase() && t.path === wantedPath);
    if (!base) {
      report(
        `endpoints.json: ${e.toolName} has fixedBody but no generated operation for ${e.method.toUpperCase()} ${e.pathPattern}; tool not registered`
      );
      continue;
    }
    derived.push({
      ...base,
      alias: e.toolName,
      parameters: (base.parameters ?? []).filter((p) => p.type !== 'Body'),
    });
  }
  return derived;
}

const allEndpoints = [
  ...api.endpoints,
  ...betaApi.endpoints,
  ...deriveFixedBodyEndpoints(endpointsData, { v1: api.endpoints, beta: betaApi.endpoints }, (m) =>
    logger.error(m)
  ),
];

const SPEC_QUERY_OPTIONS = withSkiptoken(specQueryOptions(allEndpoints));

/**
 * Prefix beta-version tools with a [beta] marker so the instability is visible in the
 * tool description itself, regardless of what (if anything) the llmTip says. Tools on
 * v1.0 (the default) are returned unchanged.
 */
function withApiVersionPrefix(description: string, config?: EndpointConfig): string {
  return config?.apiVersion === 'beta' ? `[beta] ${description}` : description;
}

/** When set to a positive integer, caps Graph `$top` on list requests (see README). */
function maxTopFromEnv(): number | undefined {
  const raw = process.env.MS365_MCP_MAX_TOP;
  if (raw === undefined || raw === '') return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) {
    logger.warn(
      `Ignoring invalid MS365_MCP_MAX_TOP=${JSON.stringify(raw)} (use a positive integer)`
    );
    return undefined;
  }
  return n;
}

function clampTopQueryParam(queryParams: Record<string, string>): void {
  const cap = maxTopFromEnv();
  if (cap === undefined || queryParams['$top'] === undefined) return;
  const requested = Number.parseInt(queryParams['$top'], 10);
  if (!Number.isFinite(requested) || requested <= cap) return;
  logger.info(`Clamping $top from ${requested} to ${cap} (MS365_MCP_MAX_TOP)`);
  queryParams['$top'] = String(cap);
}

/**
 * The --user-fields allowlist, or undefined when the boundary is off. Throws rather than
 * returning an empty list: a configured-but-empty allowlist would otherwise send `$select=`
 * and enforce nothing, which is the opposite of what asking for it means.
 */
function parseUserFields(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const fields = value
    .split(',')
    .map((field) => field.trim())
    .filter(Boolean);
  if (fields.length === 0) {
    throw new Error(
      'User field allowlist was configured but names no fields. Provide one or more comma-separated Graph fields, or omit --user-fields / MS365_MCP_USER_FIELDS.'
    );
  }
  return fields;
}

// Outlook message collections only. The path has to be a mailbox owner, optionally some
// mailFolders/childFolders nesting, and then end at messages. Matching the owner prefix and
// the collection name separately would catch /me/chats/{id}/messages, and matching any
// mailFolders descendant would catch list-mail-folders, list-mail-child-folders,
// list-mail-rules and list-mail-attachments, none of which take message KQL. /chats, /teams
// and /planner messages, and directory search, have their own conventions and are untouched.
const OUTLOOK_MAIL_PATH =
  /^\/(?:me|users\/[^/]+)(?:\/(?:mailFolders|childFolders)\/[^/]+)*\/messages(?:\/delta\(\))?$/i;

function isOutlookMailPath(path: string): boolean {
  return OUTLOOK_MAIL_PATH.test(path);
}

/** A quoted run starting at `start` (an opening quote), with escapes preserved. */
function readQuotedSegment(
  expr: string,
  start: number
): { segment: string; end: number } | undefined {
  let j = start + 1;
  let segment = '';
  while (j < expr.length) {
    // Consume an escaped backslash as a unit, otherwise the second slash pairs with a real
    // delimiter behind it and the scan runs off the end of a well-formed string.
    if (expr[j] === '\\' && expr[j + 1] === '\\') {
      segment += '\\\\';
      j += 2;
      continue;
    }
    if (expr[j] === '\\' && expr[j + 1] === '"') {
      segment += '\\"';
      j += 2;
      continue;
    }
    if (expr[j] === '"') return { segment, end: j };
    segment += expr[j];
    j += 1;
  }
  return undefined;
}

// The properties KQL recognises on a message, from the searchable-email-property table at
// learn.microsoft.com/en-us/graph/search-query-parameter. `category` is documented only on
// the Exchange page that table links to, and both spellings of hasAttachment(s) are here
// because that table and its own example disagree. Shape alone is not enough to tell a
// clause from a phrase: "RE: quarterly report" and "Q3: plan.pdf" both look like
// property:value.
const MAIL_SEARCH_PROPERTIES = new Set([
  'attachment',
  'bcc',
  'body',
  'category',
  'cc',
  'from',
  'hasattachment',
  'hasattachments',
  'importance',
  'kind',
  'participants',
  'received',
  'recipients',
  'sent',
  'size',
  'subject',
  'to',
]);

/**
 * `property:` or a comparison — `received>=2024-01-01`, `size>1000`. The value must follow
 * the operator immediately: KQL demotes a restriction with whitespace around the operator
 * to free text, so `from: the desk of the CEO` is a phrase that has to keep its quotes,
 * not a clause to unwrap.
 */
const CLAUSE_HEAD = /^([A-Za-z]+)(?::|<=|>=|<>|=|<|>)\S/;

/** KQL's boolean operators: uppercase and free-standing, per the KQL syntax reference. */
const BOOLEAN_JOIN = /\s(?:AND|OR|NOT)\s/;

/** The recognised `property:`/comparison head of a run, or null if it does not open with one. */
function clauseHead(segment: string): RegExpExecArray | null {
  const head = CLAUSE_HEAD.exec(segment);
  return head && MAIL_SEARCH_PROPERTIES.has(head[1].toLowerCase()) ? head : null;
}

/** Append a slash when the trailing run is odd, so it cannot escape a quote placed after it. */
function balanceTrailingSlashes(text: string): string {
  const slashes = text.length - text.replace(/\\+$/, '').length;
  return slashes % 2 === 1 ? `${text}\\` : text;
}

/**
 * How a quoted run should be emitted once the whole expression gains its enclosing pair.
 *
 * - `phrase` keeps the quotes where they are, escaped as \". A run holding the value of a
 *   restriction is always this, even when its text contains a colon
 *   (subject:"RE: quarterly report"), as is anything that does not open with a recognised
 *   property at all ("quarterly report", "RE: quarterly report").
 * - `clause` drops the quotes: either one bare restriction the caller quoted by mistake
 *   ("from:john" AND subject:meeting), or several joined by boolean operators and quoted as
 *   a group ("from:john AND subject:meeting" OR from:jane). Both are per-clause quoting,
 *   which is the directory convention and a 400 here.
 * - `restriction-value` moves the quotes past the operator: "subject:quarterly report"
 *   becomes subject:\"quarterly report\". Escaping in place would leave `subject:` inside
 *   the phrase as literal text and lose the restriction entirely, and dropping the quotes
 *   would bind only `quarterly` to subject and let `report` float as free text. Only moving
 *   them keeps both the property and the grouping.
 */
type RunKind = 'phrase' | 'clause' | 'restriction-value';

function classifyRun(segment: string, introducedByProperty: boolean): RunKind {
  if (introducedByProperty) return 'phrase';
  const head = clauseHead(segment);
  if (!head) return 'phrase';
  if (BOOLEAN_JOIN.test(segment) || !/\s/.test(segment)) return 'clause';
  return 'restriction-value';
}

/**
 * Rewrite the interior of a mail KQL expression so it can be wrapped in one pair of
 * double quotes. Phrase quotes are escaped as \" by analogy with the rule Microsoft
 * documents for directory search; mail's own docs never show an embedded quote, so that
 * form is inferred rather than published.
 */
function rewriteMailSearchQuotes(expr: string): string {
  let out = '';
  let i = 0;
  while (i < expr.length) {
    if (expr[i] === '\\' && expr[i + 1] === '\\') {
      out += '\\\\';
      i += 2;
      continue;
    }
    if (expr[i] === '\\' && expr[i + 1] === '"') {
      out += '\\"';
      i += 2;
      continue;
    }
    if (expr[i] !== '"') {
      out += expr[i];
      i += 1;
      continue;
    }
    // An unterminated run is read as a missing closing quote rather than a stray opening
    // one; dropping the delimiter would shed the grouping and widen the search. Its tail is
    // balanced first, because the closer synthesized below would otherwise pair with a
    // trailing backslash and let the next quote end the string early.
    const run = readQuotedSegment(expr, i);
    const segment = run ? run.segment : balanceTrailingSlashes(expr.slice(i + 1));
    const introducedByProperty = i > 0 && expr[i - 1] === ':';
    switch (classifyRun(segment, introducedByProperty)) {
      case 'clause':
        out += segment;
        break;
      case 'restriction-value': {
        const head = clauseHead(segment)!;
        const valueAt = head[0].length - 1;
        out += `${segment.slice(0, valueAt)}\\"${segment.slice(valueAt)}\\"`;
        break;
      }
      default:
        out += `\\"${segment}\\"`;
    }
    if (!run) break;
    i = run.end + 1;
  }
  return balanceTrailingSlashes(out.trim());
}

/**
 * Keeps only the members whose displayName or email contains `name`. Runs on the final
 * response body, after $select projection, so a field the caller cannot see is never
 * matched on. Blank `name` and non-collection bodies pass through unchanged.
 */
export function filterMembersByName(parsed: unknown, name: string): unknown {
  const needle = name.trim().toLowerCase();
  if (needle === '' || !isPlainObject(parsed) || !Array.isArray(parsed.value)) return parsed;
  const matches = (member: unknown): boolean =>
    isPlainObject(member) &&
    ['displayName', 'email'].some((field) => {
      const value = member[field];
      return typeof value === 'string' && value.toLowerCase().includes(needle);
    });
  return { ...parsed, value: parsed.value.filter(matches) };
}

/**
 * Outlook mail wants the whole KQL expression inside one pair of double quotes
 * ($search="from:x AND subject:y"). Models quote each clause instead
 * ($search='"from:x" AND subject:y'), or send a phrase with no enclosing pair
 * ($search='subject:"quarterly report"'). Both are 400s. Normalize to one enclosing
 * pair, mirroring the Body auto-wrap already done in executeGraphTool.
 *
 * Verified against Graph: a bare single term and a correctly wrapped expression both
 * succeed; 'subject:"quarterly report"' and '"quarterly report" AND from:x' are both
 * rejected until the enclosing pair is added.
 */
function normalizeSearchQueryParam(
  queryParams: Record<string, string>,
  path: string,
  toolAlias: string
): CallToolResult | undefined {
  if (!isOutlookMailPath(path)) return;

  const raw = queryParams['$search'];
  if (raw === undefined) return;
  const trimmed = raw.trim();

  // Nothing searchable. Deleting $search would widen the request into an unfiltered listing
  // of the whole mailbox and hand it back as though it were the search result, which is a
  // worse answer than the 400 Graph would have returned, so refuse instead.
  const noSearchableText = (): CallToolResult => {
    logger.warn(`Refusing ${toolAlias}: '$search' has no searchable text`);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'invalid_search',
            tool: toolAlias,
            message:
              'The $search parameter has no searchable text. Supply a KQL expression such as "from:john" or "subject:budget", or omit $search to list messages unfiltered.',
          }),
        },
      ],
      isError: true,
    };
  };

  if (trimmed === '' || /^["'\s]+$/.test(trimmed)) return noSearchableText();

  // An expression already inside one enclosing pair is unwrapped first, so its interior
  // is judged on its own terms and re-wrapped unchanged. Without this, a correctly
  // wrapped free-text search ("quarterly report") would be read as a phrase and become
  // a phrase search ("\"quarterly report\"").
  let expr = trimmed;
  if (expr.startsWith('"')) {
    const whole = readQuotedSegment(expr, 0);
    // No closing quote at all means the caller dropped it off the enclosing pair, not that
    // they opened a phrase. Reading it as a phrase would send a literal search for the whole
    // expression, which matches nothing and gives the model no error to correct against.
    if (!whole) expr = expr.slice(1);
    else if (whole.end === expr.length - 1) expr = whole.segment;
  }

  const inner = rewriteMailSearchQuotes(expr);
  // Unreachable while the guard above catches every all-quote/whitespace value; kept so a
  // later change to the rewriter cannot quietly send Graph $search="".
  if (inner === '') return noSearchableText();
  const normalized = `"${inner}"`;
  if (normalized !== raw) {
    logger.info(
      `Auto-corrected parameter '$search': normalized KQL quoting ${describeText(normalized)}`
    );
    queryParams['$search'] = normalized;
  }
}

/**
 * `skiptoken` takes what a model copies out of a response: the whole @odata.nextLink, a
 * `$skiptoken=...` fragment, or the bare token, percent-encoded or not. Outlook mail and
 * calendar links page with $skip instead, so that value goes out as $skip
 * (https://learn.microsoft.com/en-us/graph/query-parameters). A link carrying neither is
 * refused: forwarding it hands Graph a garbage cursor, and dropping it would return the
 * first page as though it were the next one. A deltaLink, and a nextLink that pages with
 * token=, land there too; delta tools take those in their own `token` param (deltaToken).
 */
function normalizeSkiptokenQueryParam(
  queryParams: Record<string, string>,
  toolAlias: string,
  deltaToken: DeltaTokenConfig = false
): CallToolResult | undefined {
  const raw = queryParams['$skiptoken'];
  if (raw === undefined) return;
  delete queryParams['$skiptoken'];

  let token = raw.trim();
  if (token === '') return;

  const belongsInToken = deltaToken && /token=[^&]/i.test(token);
  const cursorlessLink = (): CallToolResult => {
    logger.warn(`Refusing ${toolAlias}: 'skiptoken' has no $skiptoken or $skip to page with`);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'invalid_skiptoken',
            tool: toolAlias,
            message:
              'The value passed as skiptoken has no $skiptoken or $skip to page with.' +
              (belongsInToken
                ? ' On this tool, pass that link as token instead of skiptoken.'
                : ' Delta tools that page with a token= link take it in their token parameter, where they have one.' +
                  (paginationAllowed()
                    ? ' Remove skiptoken and retry with fetchAllPages set to true to follow the link, or remove it for the first page.'
                    : ' Remove skiptoken and retry for the first page.')),
          }),
        },
      ],
      isError: true,
    };
  };

  // Anchored on the start or a query separator, so a cursor-looking value inside another
  // param (a $filter compared against the text "$skip=100", say) cannot be read as the cursor
  const marker = token.match(/(?:^|[?&])(?:\$|%24)skiptoken=/i);
  if (marker?.index !== undefined) {
    // A nextLink can carry params after the cursor; keep only this one's value
    token = token.slice(marker.index + marker[0].length).split('&')[0];
    // A link that names the cursor but carries no value is not a first-page call
    if (token === '') return cursorlessLink();
  } else if (/:\/\/|\?|^(?:\$|%24)\w+=/.test(token)) {
    const skip = token.match(/(?:^|[?&])(?:\$|%24)skip=(\d+)(?=&|$)/i)?.[1];
    if (skip === undefined) return cursorlessLink();
    logger.info(
      `Auto-corrected parameter 'skiptoken': link pages with $skip, sending $skip=${skip}`
    );
    queryParams['$skip'] = skip;
    return;
  }

  if (token.includes('%')) {
    try {
      token = decodeURIComponent(token);
    } catch {
      logger.warn('skiptoken looks percent-encoded but could not be decoded; sending as-is');
    }
  }
  queryParams['$skiptoken'] = token;
}

/**
 * `token` (endpoints with deltaToken) takes the delta state Graph hands back: the bare token,
 * `latest`, or the whole @odata.nextLink / @odata.deltaLink, whose token sits in a query
 * string (`?token=...`) or in function form (`delta(token='...')`). The token is sent as
 * Graph's `token` query parameter, percent-decoded once so it is not encoded twice
 * (https://learn.microsoft.com/en-us/graph/api/driveitem-delta). A link with a $deltatoken
 * instead resends that. A link carrying neither is refused rather than starting a full
 * enumeration the caller did not ask for.
 *
 * With deltaToken "$deltatoken" it takes the deltaLink or the bare token, sent as $deltatoken.
 * Graph ignores token= there and answers latest with a full sync, both without an error, so
 * latest is refused too (#907).
 */
function normalizeDeltaTokenParam(
  raw: unknown,
  queryParams: Record<string, string>,
  toolAlias: string,
  deltaToken: DeltaTokenConfig
): CallToolResult | undefined {
  if (raw === undefined || raw === null) return;

  const invalidToken = (): CallToolResult => {
    logger.warn(`Refusing ${toolAlias}: 'token' has no token value to resume from`);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'invalid_delta_token',
            tool: toolAlias,
            message:
              deltaToken === '$deltatoken'
                ? 'token takes the @odata.deltaLink from the last sync, or the bare token from it. An @odata.nextLink goes in skiptoken. Remove token to start a new sync. There is no latest: to leave out older items, give that new sync a filter or start date, where the tool takes one.'
                : 'The value passed as token has no token= value. Pass the @odata.nextLink or @odata.deltaLink this tool returned, the bare token from it, or latest. Remove token to enumerate from the start.',
          }),
        },
      ],
      isError: true,
    };
  };

  // execute-tool passes values unchecked, and an empty array would read as no token
  if (typeof raw !== 'string') return invalidToken();
  let token = raw.trim();
  if (token === '') return;

  const deltatoken = token.match(/(?:^|[?&])(?:\$|%24)deltatoken=([^&#]*)/i)?.[1];
  if (deltaToken === '$deltatoken') {
    // skiptoken says to keep the other arguments, so page two of a resumed sync still has
    // token. The page link holds the sync state, and Graph refuses a request with both
    if (queryParams['$skiptoken'] !== undefined) return;
    // Another link, or a piece of one such as $skiptoken=..., is not a bare token
    const isBare = !/:\/\/|[?(]|^(?:\$|%24)?\w*(?:token|skip)=/i.test(token);
    const state = decodeOnce(deltatoken ?? (isBare ? token : '')).trim();
    if (state === '' || /^latest$/i.test(state)) return invalidToken();
    queryParams['$deltatoken'] = state;
    return;
  }

  // Anchored on the start or a separator, so $deltatoken= and $skiptoken= are not read as token=
  const marker = token.match(/(?:^|[?&(,])token=(?:'([^']*)'|([^&)#']*))/i);
  if (marker) {
    token = marker[1] ?? marker[2];
  } else if (/:\/\/|[?(]/.test(token)) {
    if (!deltatoken) return invalidToken();
    queryParams['$deltatoken'] = decodeOnce(deltatoken);
    return;
  }
  if (token === '') return invalidToken();
  queryParams['token'] = decodeOnce(token);
}

function decodeOnce(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    logger.warn('Delta token looks percent-encoded but could not be decoded; sending as-is');
    return value;
  }
}

const DEFAULT_MAX_ITEMS = 10_000;

// Canonical definitions of paginationAllowed and
// positiveIntFromEnv live in lib/param-descriptions.ts so tool-schema.ts can use
// them without circling back through graph-tools.ts, and so the description text
// they parameterize can't drift between the two registration paths (see that
// file's header comment).

// Canonical definition lives in lib/destructive-ops.ts so tool-schema.ts can
// use it without circling back through graph-tools.ts; re-exported here for
// external callers (tests, etc.) that imported it from this module.
export { isDestructiveOperation };

/**
 * Defense-in-depth: destructive tools require an explicit `confirm: true` from
 * the caller before they reach Microsoft Graph. Mitigates accidental
 * sendMail / deleteEvent / etc. when an LLM misroutes a request or follows an
 * injected instruction. Opt in per-deployment via MS365_MCP_REQUIRE_CONFIRM=true
 * (default off, so the gate is a non-breaking, additive opt-in that can coexist
 * with client-side elicitation prompts).
 */
function isConfirmGateEnabled(): boolean {
  return process.env.MS365_MCP_REQUIRE_CONFIRM === 'true';
}

function resolveStrictParams(option?: boolean): boolean {
  if (option !== undefined) return option;
  return (
    process.env.MS365_MCP_STRICT_PARAMS === 'true' || process.env.MS365_MCP_STRICT_PARAMS === '1'
  );
}

type GraphToolRegistry = ReadonlyMap<
  string,
  { tool: (typeof allEndpoints)[number]; config: EndpointConfig | undefined }
>;

/**
 * When a /me/... tool is called with userId / user-id as its only unrecognized
 * parameter, point to the registered /users/:userId/... counterpart if one is
 * enabled on this server (e.g. get-calendar-view -> get-shared-calendar-view).
 */
function findUserScopedTwinTool(
  tool: (typeof allEndpoints)[number],
  config: EndpointConfig | undefined,
  unrecognizedParams: readonly string[],
  availableTools?: GraphToolRegistry
): string | undefined {
  if (!availableTools || config?.fixedBody || !tool.path.startsWith('/me/')) return undefined;
  if (!unrecognizedParams.every((name) => name === 'userId' || name === 'user-id')) {
    return undefined;
  }
  const targetPath = `/users/:userId${tool.path.slice('/me'.length)}`;
  const method = tool.method.toLowerCase();
  for (const [alias, entry] of availableTools) {
    if (
      !entry.config?.fixedBody &&
      entry.tool.method.toLowerCase() === method &&
      entry.tool.path === targetPath
    ) {
      return alias;
    }
  }
  return undefined;
}

const CALENDAR_VIEW_PATH = /^\/(?:me|users\/[^/]+)(?:\/calendars\/[^/]+)?\/calendarView$/i;

/**
 * Graph's calendarView answers a $filter on subject with 500 ErrorInternalServerError
 * (System.NullReferenceException) as soon as one event of the window has a null subject;
 * the same filter passes on a window without such an event. Leading the filter with
 * `subject ne null` makes it pass; the guard has no effect anywhere else in the filter.
 * A filter that already compares subject to null is left as written.
 */
function guardCalendarViewSubjectFilter(
  queryParams: Record<string, string>,
  tool: (typeof allEndpoints)[number]
): void {
  const filter = queryParams['$filter']?.trim();
  if (!filter || tool.method.toUpperCase() !== 'GET' || !CALENDAR_VIEW_PATH.test(tool.path)) {
    return;
  }
  const outsideLiterals = filter.replace(/'(?:[^']|'')*'/g, "''");
  if (
    !/\bsubject\b/i.test(outsideLiterals) ||
    /\bsubject\s+(?:eq|ne)\s+null\b/i.test(outsideLiterals)
  ) {
    return;
  }
  queryParams['$filter'] = `subject ne null and (${filter})`;
}

function unknownParametersError(
  toolAlias: string,
  unrecognizedParams: readonly string[],
  suggestedTool?: string
): CallToolResult {
  logger.warn(
    `Refusing ${toolAlias}: unrecognized parameter(s) ${unrecognizedParams.map(describeText).join(', ')}`
  );
  const quoted = unrecognizedParams.map((name) => `'${name}'`).join(', ');
  const prefix =
    unrecognizedParams.length === 1
      ? `Unknown parameter ${quoted} for tool '${toolAlias}'.`
      : `Unknown parameters ${quoted} for tool '${toolAlias}'.`;
  const guidance = suggestedTool
    ? ` This tool operates on the signed-in user (/me); use '${suggestedTool}' for another user.`
    : ' Check the tool schema for accepted parameters.';
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: 'unknown_parameter',
          tool: toolAlias,
          parameters: unrecognizedParams,
          ...(suggestedTool ? { suggestedTool } : {}),
          message: `${prefix}${guidance}`,
        }),
      },
    ],
    isError: true,
  };
}

type TextContent = {
  type: 'text';
  text: string;
  [key: string]: unknown;
};

type ImageContent = {
  type: 'image';
  data: string;
  mimeType: string;
  [key: string]: unknown;
};

type AudioContent = {
  type: 'audio';
  data: string;
  mimeType: string;
  [key: string]: unknown;
};

type ResourceTextContent = {
  type: 'resource';
  resource: {
    text: string;
    uri: string;
    mimeType?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

type ResourceBlobContent = {
  type: 'resource';
  resource: {
    blob: string;
    uri: string;
    mimeType?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

type ResourceContent = ResourceTextContent | ResourceBlobContent;

type ContentItem = TextContent | ImageContent | AudioContent | ResourceContent;

interface CallToolResult {
  content: ContentItem[];
  _meta?: Record<string, unknown>;
  isError?: boolean;

  [key: string]: unknown;
}

function auditHttpStatus(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

function auditErrorCode(value: unknown): string | number | undefined {
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

function auditNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function auditStringNumberMap(value: unknown): Record<string, number> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;

  const entries = Object.entries(value).filter(
    (entry): entry is [string, number] =>
      typeof entry[1] === 'number' && Number.isInteger(entry[1]) && entry[1] >= 0
  );

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function graphResponseAuditFields(
  response: Pick<CallToolResult, '_meta' | 'isError'>
): Pick<
  AuditEvent,
  | 'http_status'
  | 'error_code'
  | 'graph_batch_subrequest_count'
  | 'graph_batch_http_status_counts'
  | 'graph_batch_error_code_counts'
  | 'result_count'
  | 'result_has_more'
  | 'response_bytes'
> {
  const httpStatus = auditHttpStatus(response._meta?.http_status);
  const errorCode = response.isError ? auditErrorCode(response._meta?.error_code) : undefined;
  const graphBatchSubrequestCount = auditNonNegativeInteger(
    response._meta?.graph_batch_subrequest_count
  );
  const graphBatchHttpStatusCounts = auditStringNumberMap(
    response._meta?.graph_batch_http_status_counts
  );
  const graphBatchErrorCodeCounts = auditStringNumberMap(
    response._meta?.graph_batch_error_code_counts
  );
  const resultCount = auditNonNegativeInteger(response._meta?.result_count);
  const responseBytes = auditNonNegativeInteger(response._meta?.response_bytes);
  const resultHasMore =
    typeof response._meta?.result_has_more === 'boolean'
      ? response._meta.result_has_more
      : undefined;

  return {
    ...(resultCount !== undefined ? { result_count: resultCount } : {}),
    ...(resultHasMore !== undefined ? { result_has_more: resultHasMore } : {}),
    ...(responseBytes !== undefined ? { response_bytes: responseBytes } : {}),
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    ...(graphBatchSubrequestCount !== undefined
      ? { graph_batch_subrequest_count: graphBatchSubrequestCount }
      : {}),
    ...(graphBatchHttpStatusCounts !== undefined
      ? { graph_batch_http_status_counts: graphBatchHttpStatusCounts }
      : {}),
    ...(graphBatchErrorCodeCounts !== undefined
      ? { graph_batch_error_code_counts: graphBatchErrorCodeCounts }
      : {}),
  };
}

// Graph is inconsistent about casing: entity creation (POST /me/messages) uses
// camelCase body fields, while action endpoints (POST .../forward, /me/sendMail)
// use PascalCase. Matched case-insensitively so both are covered.
const RECIPIENT_FIELDS = new Set([
  'torecipients',
  'ccrecipients',
  'bccrecipients',
  'attendees',
  // driveItem /invite mails an outsider a link to the file
  'recipients',
]);
// Worst shape the docstring below promises to cover is 7, not 4: a graph-batch
// sub-request carrying an itemAttachment lands at requests -> request -> body -> message
// -> attachments -> attachment -> item, and the attached message's own toRecipients match
// there. That leaves one level spare, so this can't be trimmed without giving that case
// up - there's a test pinning it. Arrays charge depth too - traversing them for free
// leaves an array-only path unbounded, and this runs inside the catch handler where a
// stack overflow would take the audit record with it.
const MAX_BODY_DEPTH = 8;
// A big distribution list would otherwise dump every domain into one audit line, at
// a length the caller picks. recipient_count is untouched, so we never lose how many.
const MAX_RECIPIENT_DOMAINS = 50;

// Graph matches property names case-insensitively, so we have to as well - or a
// PascalCase payload sends mail the log never sees
function lookupCaseInsensitive(node: unknown, lowerName: string): unknown {
  if (!node || typeof node !== 'object') return undefined;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key.toLowerCase() === lowerName) return value;
  }
  return undefined;
}

// Recipients are not one shape: mail and events use emailAddress.address, driveItem
// /invite uses email, meeting participants use upn. alias/objectId name someone with
// no domain at all - those still count, they just don't add one.
function readAddress(entry: unknown): string | undefined {
  // Graph 400s a bare string in a recipient array, but the attempt is the signal and
  // everything else here reads high - this shouldn't be the one place that reads low
  if (typeof entry === 'string') return entry;

  const emailAddress = lookupCaseInsensitive(entry, 'emailaddress');
  const candidates = [
    typeof emailAddress === 'string'
      ? emailAddress
      : lookupCaseInsensitive(emailAddress, 'address'),
    lookupCaseInsensitive(entry, 'email'),
    lookupCaseInsensitive(entry, 'upn'),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return undefined;
}

// Positive check, not suffix-stripping. Everything after the last @ is caller-controlled
// and Graph tolerates enough junk that subtracting kept losing - "example.com/path" and
// "evil<script" both got through. Anything that isn't a plain dotted hostname gets dropped.
const DOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
// Longest a domain can legally be (RFC 1035). The pattern accepts any length, and the
// 50-entry cap only bounds how many domains land in a record, not how long each one is -
// without this one address picks the size of the audit line. Tested before the pattern so
// a caller can't make us scan a huge string either.
const MAX_DOMAIN_LENGTH = 253;

function addRecipient(entry: unknown, domains: Set<string>, counter: { count: number }): void {
  // Count the entry, not our ability to parse it
  counter.count += 1;

  const address = readAddress(entry);
  if (address === undefined) return;
  const at = address.lastIndexOf('@');
  if (at <= 0 || at >= address.length - 1) return;
  // Peel the wrappers Graph tolerates, then let the pattern decide
  const domain = address
    .slice(at + 1)
    .trim()
    .split(/\s/)[0]
    .replace(/[>.]+$/, '')
    .toLowerCase();
  if (domain.length <= MAX_DOMAIN_LENGTH && DOMAIN_PATTERN.test(domain)) domains.add(domain);
}

function collectRecipients(
  node: unknown,
  domains: Set<string>,
  counter: { count: number },
  depth = 0
): void {
  if (!node || typeof node !== 'object' || depth > MAX_BODY_DEPTH) return;

  if (Array.isArray(node)) {
    for (const item of node) collectRecipients(item, domains, counter, depth + 1);
    return;
  }

  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (RECIPIENT_FIELDS.has(key.toLowerCase()) && Array.isArray(value)) {
      for (const entry of value) addRecipient(entry, domains, counter);
      continue;
    }
    // Walk everything, not an allowlist of container names - a recipient list
    // nested somewhere we didn't think of still sends real mail
    collectRecipients(value, domains, counter, depth + 1);
  }
}

const AAD_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORTHAND_AT = /<at\s+user-id="([^"]*)">([^<]*)<\/at>/gi;
// Any tag that tries the shorthand, well-formed or not. A malformed one must be refused:
// left alone it is posted to colleagues as literal text and nobody is notified.
const HAS_SHORTHAND = /<at\b[^>]*\buser-id\b/i;

/**
 * Teams mentions need numbered <at id="N"> tags plus a matching `mentions` array, and a
 * mismatch is a 400. Models write <at user-id="<aad-guid>">Name</at> instead; this
 * numbers each tag above any id already present and builds the mentions entries.
 * Bodies without the shorthand and non-object bodies pass through. The shorthand with
 * non-html content, or in a form it cannot rewrite, is an error rather than a literal tag.
 */
export function rewriteMentionShorthand(body: unknown): { body: unknown; error?: string } {
  if (!isPlainObject(body) || !isPlainObject(body.body)) return { body };
  const itemBody = body.body;
  const content = itemBody.content;
  if (typeof content !== 'string' || !HAS_SHORTHAND.test(content)) return { body };
  if (String(itemBody.contentType).toLowerCase() !== 'html') {
    return {
      body,
      error:
        'The <at user-id> mention shorthand needs contentType "html" on the message body. Set body.contentType to "html".',
    };
  }

  const existing = Array.isArray(body.mentions) ? body.mentions : [];
  let nextId = 0;
  for (const m of existing) {
    if (isPlainObject(m) && typeof m.id === 'number') nextId = Math.max(nextId, m.id + 1);
  }
  for (const m of content.matchAll(/<at\s+id="(\d+)"/gi)) {
    nextId = Math.max(nextId, Number(m[1]) + 1);
  }

  const added: unknown[] = [];
  let error: string | undefined;
  const rewritten = content.replace(SHORTHAND_AT, (tag, userId: string, name: string) => {
    if (!AAD_GUID.test(userId)) {
      error ??= `Mention user-id "${userId}" is not an Entra object id (GUID). Use the userId from list-team-members or list-chat-members.`;
      return tag;
    }
    const id = nextId++;
    added.push({
      id,
      mentionText: name,
      mentioned: { user: { id: userId, displayName: name, userIdentityType: 'aadUser' } },
    });
    return `<at id="${id}">${name}</at>`;
  });

  if (error) return { body, error };
  if (HAS_SHORTHAND.test(rewritten)) {
    return {
      body,
      error:
        'Unsupported mention tag form. Write <at user-id="<guid>">Name</at> with double quotes, no other attributes and plain text inside.',
    };
  }
  return {
    body: { ...body, body: { ...itemBody, content: rewritten }, mentions: [...existing, ...added] },
  };
}

// A body that failed schema parsing goes to Graph as a raw string, and mail sent that way
// would record nothing. Only a JSON-shaped string can carry recipients though: the binary
// upload tools send base64, and parsing that threw on every single upload.
function bodyForRecipientWalk(body: unknown): unknown {
  if (typeof body !== 'string') return body;
  if (!/^\s*[{[]/.test(body)) return undefined;
  return JSON.parse(body);
}

/**
 * Derives recipient metadata from an outgoing request body for the audit trail.
 *
 * A send, forward or meeting invite records that the tool ran but not who it
 * reached, so an instruction injected via message content that quietly addresses
 * something outside the organisation looks identical in the log to a legitimate
 * reply.
 *
 * Domains, not addresses. The detection question is "did this leave the
 * organisation", which a domain answers; the full address is message content and
 * logging it by default would be a heavier privacy cost than the signal
 * justifies. Counts alone cannot distinguish internal from external.
 *
 * Covers mail recipients, event attendees and driveItem /invite recipients, at
 * any casing and up to MAX_BODY_DEPTH levels down, including inside a
 * graph-batch sub-request and inside a body forwarded as a raw JSON string.
 *
 * recipient_count is entries in a recipient-shaped array; a driveRecipient given
 * only as alias or objectId counts but yields no domain. Keyed on body shape,
 * not on the endpoint, so drafts and event edits count like real sends, and so
 * does an attached message's own toRecipients inside an itemAttachment. Reads
 * high rather than low, which is the safe direction for a detection signal.
 *
 * Gaps remain, so absence of these fields is NOT evidence that nothing left
 * the organisation:
 *  - On `reply` / `replyAll`, recipients added via the optional `Message` are
 *    recorded, but the original thread's are resolved server-side by Graph and
 *    never appear. A plain reply-all to a wide external thread records nothing.
 *  - `POST /me/messages/{id}/send` carries no body. Its recipients were logged
 *    when the draft was created, but only if the draft was created through this
 *    server; one composed in Outlook and sent here records nothing.
 *
 * Policy-denied attempts (`tool.denied`) also record none, but nothing was sent.
 */
function recipientAuditFields(
  body: unknown
): Pick<AuditEvent, 'recipient_count' | 'recipient_domains' | 'recipient_domains_truncated'> {
  const domains = new Set<string>();
  const counter = { count: 0 };
  // Broader than a recursion guard on purpose: this also runs on the catch path, where
  // throwing would cost the audit record AND the caller's error response. Losing the
  // fields beats losing both.
  try {
    collectRecipients(bodyForRecipientWalk(body), domains, counter);
  } catch (error) {
    logger.warn(
      `Skipped recipient audit metadata: ${error instanceof Error ? error.message : 'unknown error'}`
    );
    return {};
  }

  if (counter.count === 0) return {};
  const sorted = [...domains].sort();
  const capped = sorted.slice(0, MAX_RECIPIENT_DOMAINS);
  return {
    recipient_count: counter.count,
    ...(capped.length > 0 ? { recipient_domains: capped } : {}),
    ...(sorted.length > capped.length ? { recipient_domains_truncated: true } : {}),
  };
}

function thrownErrorAuditFields(error: unknown): Pick<AuditEvent, 'http_status' | 'error_code'> {
  const err = error as {
    code?: string | number;
    status?: string | number;
    httpStatus?: string | number;
    graphErrorCode?: string | number;
  };
  const httpStatus = auditHttpStatus(err?.httpStatus ?? err?.status);
  const errorCode = auditErrorCode(err?.graphErrorCode ?? err?.code ?? err?.status);

  return {
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
  };
}

async function executeUtilityTool(
  utility: UtilityTool,
  ctx: UtilityToolContext,
  params: Record<string, unknown>
): Promise<CallToolResult> {
  if (ctx.strictParams) {
    const allowedParams = utility.buildSchema(ctx);
    const unrecognizedParams = Object.keys(params).filter((key) => !hasOwn(allowedParams, key));
    if (unrecognizedParams.length > 0) {
      return unknownParametersError(utility.name, unrecognizedParams);
    }
  }

  const requestId = randomUUID();
  const startTime = Date.now();
  const upn = getUserIdentityForAudit(getRequestTokens()?.accessToken);

  try {
    const response = await utility.execute(params, ctx);
    auditLog({
      event: 'tool.call',
      request_id: requestId,
      user_principal_name: upn,
      tool: utility.name,
      http_method: utility.method.toUpperCase(),
      status: response.isError ? 'error' : 'success',
      duration_ms: Date.now() - startTime,
      ...graphResponseAuditFields(response),
    });
    return response;
  } catch (error) {
    const err = error as { name?: string };
    auditLog({
      event: 'tool.call',
      request_id: requestId,
      user_principal_name: upn,
      tool: utility.name,
      http_method: utility.method.toUpperCase(),
      status: 'error',
      duration_ms: Date.now() - startTime,
      error_type: err?.name || 'Error',
      ...thrownErrorAuditFields(error),
    });
    throw error;
  }
}

interface UtilityToolContext {
  graphClient: GraphClient;
  authManager?: AuthManager;
  multiAccount: boolean;
  accountNames: string[];
  userFields?: string[];
  strictParams?: boolean;
}

interface UtilityTool {
  name: string;
  // Synthetic for display in search-tools / get-tool-schema. The `tool:` prefix
  // marks these as non-Graph so an LLM doesn't try to construct a Graph URL from them.
  method: string;
  path: string;
  description: string;
  searchKeywords?: string;
  buildSchema: (ctx: UtilityToolContext) => Record<string, z.ZodTypeAny>;
  execute: (params: Record<string, unknown>, ctx: UtilityToolContext) => Promise<CallToolResult>;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
  // Kept under --read-only even though readOnlyHint is false. Only for a tool that
  // never writes to Microsoft 365.
  allowedInReadOnly?: boolean;
  // When true, this tool reads or writes the server's local filesystem and is only
  // registered in stdio mode, or over HTTP with --http-local-file-tools.
  stdioOnly?: boolean;
  // Registered only while this returns true, for a tool that needs operator opt-in.
  enabled?: () => boolean;
  // Works only on the signed-in user's own /me paths, so it is hidden in --app-mode.
  meOnly?: boolean;
}

export function isUtilityToolAvailable(
  utility: UtilityTool,
  options: { readOnly: boolean; httpMode: boolean; scopeMode: ScopeMode }
): boolean {
  if (options.readOnly && !utility.readOnlyHint && !utility.allowedInReadOnly) return false;
  if (options.httpMode && utility.stdioOnly) return false;
  if (options.scopeMode === 'app' && utility.meOnly) return false;
  if (utility.enabled && !utility.enabled()) return false;
  return true;
}

interface DisabledToolScope {
  toolName: string;
  missingScopes: string[];
}

type ToolDeniedReason = 'allowed_scopes' | 'tool_allowlist';

interface DeniedToolPolicy {
  toolName: string;
  reason: ToolDeniedReason;
  missingScopes?: string[];
  pathPattern?: string;
}

function formatDisabledToolsForLog(disabledTools: DisabledToolScope[]): string {
  const shown = disabledTools
    .slice(0, 20)
    .map((tool) => `${tool.toolName} (missing: ${tool.missingScopes.join(', ')})`);
  const suffix =
    disabledTools.length > shown.length ? `, ... +${disabledTools.length - shown.length} more` : '';
  return `${shown.join('; ')}${suffix}`;
}

function deniedToolPolicyForGraphTool(
  tool: (typeof allEndpoints)[number],
  config: EndpointConfig | undefined,
  reason: ToolDeniedReason,
  missingScopes?: string[]
): DeniedToolPolicy {
  return {
    toolName: tool.alias,
    reason,
    ...(missingScopes && missingScopes.length > 0 ? { missingScopes } : {}),
    pathPattern: config?.pathPattern ?? tool.path,
  };
}

function collectDeniedToolPolicies(options: {
  readOnly: boolean;
  noDelete: boolean;
  scopeMode: ScopeMode;
  enabledToolsRegex?: RegExp;
  allowedScopesValue?: string;
  httpMode: boolean;
}): Map<string, DeniedToolPolicy> {
  const deniedTools = new Map<string, DeniedToolPolicy>();
  const allowedScopes = parseAllowedScopes(options.allowedScopesValue);

  for (const tool of allEndpoints) {
    const endpointConfig = endpointsData.find((e) => e.toolName === tool.alias);
    if (!isEndpointInScopeMode(endpointConfig, options.scopeMode)) {
      continue;
    }

    if (!isOperationAllowed(tool.method, endpointConfig, options)) {
      continue;
    }

    if (options.enabledToolsRegex && !options.enabledToolsRegex.test(tool.alias)) {
      deniedTools.set(
        tool.alias,
        deniedToolPolicyForGraphTool(tool, endpointConfig, 'tool_allowlist')
      );
      continue;
    }

    const missingScopes =
      allowedScopes !== undefined && !endpointConfig
        ? ['endpoint scope metadata']
        : getMissingAllowedScopesForGroups(
            getEndpointScopeGroups(endpointConfig, options.scopeMode),
            allowedScopes
          );
    if (missingScopes.length > 0) {
      deniedTools.set(
        tool.alias,
        deniedToolPolicyForGraphTool(tool, endpointConfig, 'allowed_scopes', missingScopes)
      );
    }
  }

  for (const utility of UTILITY_TOOLS) {
    if (!isUtilityToolAvailable(utility, options)) continue;
    if (options.enabledToolsRegex && !options.enabledToolsRegex.test(utility.name)) {
      deniedTools.set(utility.name, {
        toolName: utility.name,
        reason: 'tool_allowlist',
      });
    }
  }

  return deniedTools;
}

function auditToolDenied(policy: DeniedToolPolicy, params: Record<string, unknown> = {}): void {
  const targetResource = policy.pathPattern
    ? deriveTargetResource({ pathPattern: policy.pathPattern, params })
    : undefined;

  auditLog({
    event: 'tool.denied',
    request_id: randomUUID(),
    user_principal_name: getUserIdentityForAudit(getRequestTokens()?.accessToken),
    tool: policy.toolName,
    status: 'denied',
    reason: policy.reason,
    ...(policy.missingScopes ? { missing_scopes: policy.missingScopes } : {}),
    ...(targetResource ? { target_resource: targetResource } : {}),
  });
}

function deniedToolResult(policy: DeniedToolPolicy): SdkCallToolResult {
  const why =
    policy.reason === 'allowed_scopes'
      ? `it needs scopes this server does not allow (${(policy.missingScopes ?? []).join(', ')})`
      : 'it is not in the enabled tool list';
  return {
    content: [
      {
        type: 'text',
        text: `Tool ${policy.toolName} is not available in this server configuration: ${why}.`,
      },
    ],
    isError: true,
  };
}

// The SDK has no public hook in front of McpServer's tools/call, so wrap the stored handler
function installDeniedToolAuditHandler(
  server: McpServer,
  deniedTools: ReadonlyMap<string, DeniedToolPolicy>
): void {
  if (deniedTools.size === 0) return;

  const lowLevel = server.server;
  const handlers = (
    lowLevel as unknown as {
      _requestHandlers?: Map<string, (request: unknown, ctx: ServerContext) => Promise<Result>>;
    }
  )._requestHandlers;
  const original = handlers?.get('tools/call');
  if (!original) {
    // Throw rather than serve without the audit trail
    throw new Error('Cannot install the denied-tool audit hook: tools/call handler not found');
  }

  lowLevel.setRequestHandler('tools/call', async (request, ctx) => {
    const policy = deniedTools.get(request.params.name);
    if (policy) {
      const params =
        request.params.arguments && typeof request.params.arguments === 'object'
          ? (request.params.arguments as Record<string, unknown>)
          : {};
      auditToolDenied(policy, params);
      // The SDK would answer -32602 "not found", and many hosts show that as a bare failure
      return deniedToolResult(policy);
    }

    return (await original(request, ctx)) as SdkCallToolResult;
  });
}

/**
 * In OAuth/HTTP bearer mode the `account` parameter cannot switch identities —
 * every Graph call uses the connecting client's bearer token. Previously a
 * provided `account` was silently ignored and the bearer user's data returned
 * (discussion #467). Returns an error message when an `account` param is
 * provided that the bearer identity cannot honor; a param matching the bearer's
 * own identity passes through. Returns null when account routing via the MSAL
 * cache is available (stdio mode, or HTTP with --trust-proxy-auth).
 */
async function checkAccountParamInBearerMode(
  accountParam: string | undefined,
  authManager?: AuthManager
): Promise<string | null> {
  if (!accountParam || !authManager) return null;
  const contextToken = getRequestTokens()?.accessToken;
  if (!contextToken && !authManager.isOAuthModeEnabled()) return null;
  const bearerToken = contextToken ?? (await authManager.getToken().catch(() => null)) ?? undefined;
  const bearerIdentity = getUserIdentityForAudit(bearerToken);
  if (bearerIdentity && bearerIdentity.toLowerCase() === accountParam.toLowerCase()) return null;
  return (
    `The 'account' parameter is not supported in HTTP/OAuth mode: every request uses the identity ` +
    `of the connecting client's bearer token` +
    (bearerIdentity ? ` ('${bearerIdentity}')` : '') +
    `, so account switching is not possible. To act as '${accountParam}', reconnect the MCP client ` +
    `authenticated as that account, or run the server in stdio mode (or HTTP with --trust-proxy-auth) ` +
    `where cached accounts are available.`
  );
}

/**
 * Mint a server-served download URL for a Graph byte resource Graph itself
 * exposes no pre-authenticated URL for, or return null if minting is off.
 *
 * **This grants no authority the calling agent did not already hold.** Every
 * target that reaches here is one `download-bytes` would fetch for the same
 * caller on the same account; the ticket only moves those bytes out of the
 * agent's context window and into a direct transfer. That is the whole
 * security argument for the feature, and it is why minting is scoped to the
 * byte endpoints below rather than to any Graph path.
 *
 * Returns null when the feature is disabled, so the caller falls through to
 * the refusal it would have given before -- the tool's behaviour is unchanged
 * for anyone not running with `--enable-attachment-urls`.
 */
const UPLOAD_TARGET = /^(\/me|\/users\/[^/]+)\/(messages|events)\/[^/]+\/attachments$/;
const UPLOAD_CONTENT_TYPE = /^[\w.+-]+\/[\w.+-]+$/;
/** Content-ID of an inline attachment: what the body references as cid:<contentId>. */
const UPLOAD_CONTENT_ID = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,99}$/;
const UPLOAD_CONTENT_ID_ERROR =
  'contentId may hold letters, digits, ".", "_", "@" and "-" (at most 100), e.g. signature-photo.';
const contentIdSchema = z
  .string()
  .optional()
  .describe(
    'Attach inline under this Content-ID instead of as a regular attachment, so the HTML body can show the file with <img src="cid:<contentId>">, e.g. a picture in an email signature. Letters, digits, ".", "_", "@", "-".'
  );

const UPLOAD_TARGET_ERROR =
  'target must be the attachments collection of a draft message or an event: /me/messages/{message-id}/attachments or /me/events/{event-id}/attachments (or /users/{user-id}/... for another mailbox).';

// A OneDrive or SharePoint folder the uploaded file lands in: a drive's root or a folder
// item, addressed by id. The server appends :/{name}:/content itself.
const DRIVE_UPLOAD_TARGET =
  /^(?:\/drives\/[^/]+|\/(?:me|users\/[^/]+|groups\/[^/]+|sites\/[^/]+)\/drive|\/(?:groups|sites)\/[^/]+\/drives\/[^/]+)\/(?:root|items\/[^/]+)$/;
const UPLOAD_ANY_TARGET_ERROR = `${UPLOAD_TARGET_ERROR} Or a OneDrive/SharePoint folder: /me/drive/root, /me/drive/items/{folder-id}, /drives/{drive-id}/items/{folder-id} or /sites/{site-id}/drive/items/{folder-id}.`;
// Characters OneDrive and SharePoint refuse in a file name; "/" and "\" would also turn
// the name into a path.
const DRIVE_NAME_FORBIDDEN = /["*:<>?/\\|]/;
const DRIVE_CONFLICT_BEHAVIORS = ['fail', 'replace', 'rename'] as const;

function uploadError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true };
}

function cleanAttachmentName(name: string): string {
  return Array.from(name.trim())
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code > 0x1f && code !== 0x7f;
    })
    .join('')
    .slice(0, 255);
}

/** False for a string with a lone surrogate, which encodeURIComponent cannot encode. */
function isEncodable(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a driveItem's downloadUrl only works with a token. Microsoft is retiring the
 * tempauth token in these URLs (#924): the property then holds a SharePoint URL without one,
 * or a Graph URL (Microsoft announced /contentStream, live tests gave /content). Anything
 * else passes, as consumer OneDrive has had other token-carrying URL shapes.
 */
function needsAuthorization(downloadUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(downloadUrl);
  } catch {
    return false;
  }
  const isGraph =
    /^(?:(?:dod-)?graph\.microsoft\.(?:com|us)|microsoftgraph\.chinacloudapi\.cn)$/.test(
      url.hostname
    );
  if (isGraph || url.pathname.endsWith('/contentStream')) return true;
  const isSharePoint =
    /\.sharepoint(?:-mil)?\.(?:com|us|cn)$/.test(url.hostname) ||
    url.pathname.endsWith('/_layouts/15/download.aspx');
  return isSharePoint && !url.searchParams.get('tempauth');
}

/** An empty or non-string contentId means a regular attachment. */
function optionalContentId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Mint an upload ticket for `target`, the `/attachments` collection of a draft
 * message or an event, redeemed by one PUT of the file bytes. Same identity
 * rules as mintDownloadUrl: when Graph identity came from the request, the
 * ticket keeps that token and the upload is attached as that caller.
 */
async function mintUploadUrl(
  target: string,
  name: string,
  contentType: string,
  accountParam: string | undefined,
  authManager: AuthManager | undefined,
  contentId?: string,
  conflictBehavior?: unknown
): Promise<CallToolResult> {
  const minting = getAttachmentMinting();
  const isDrive = DRIVE_UPLOAD_TARGET.test(target);
  if (!minting) {
    if (isDrive) {
      return uploadError(
        'This server is not running with --enable-attachment-urls, so no upload URL can be minted. Upload the file with upload-file-content (up to 250 MB as base64), or get a Graph upload URL with create-upload-session, which only works without a SharePoint token while the tenant still issues pre-authenticated URLs.'
      );
    }
    const smallFileTool = target.includes('/events/')
      ? 'add-calendar-event-attachment'
      : target.startsWith('/users/')
        ? 'add-shared-mailbox-attachment'
        : 'add-mail-attachment';
    return uploadError(
      `This server is not running with --enable-attachment-urls, so no upload URL can be minted. Attach small files with ${smallFileTool} (base64 contentBytes).`
    );
  }
  if ((!UPLOAD_TARGET.test(target) && !isDrive) || !isPlainGraphPath(target)) {
    return uploadError(UPLOAD_ANY_TARGET_ERROR);
  }
  const cleanName = cleanAttachmentName(name);
  if (!cleanName) return uploadError('name is required.');
  if (!UPLOAD_CONTENT_TYPE.test(contentType)) {
    return uploadError('contentType must be a MIME type such as application/pdf.');
  }
  if (contentId !== undefined && !UPLOAD_CONTENT_ID.test(contentId)) {
    return uploadError(UPLOAD_CONTENT_ID_ERROR);
  }
  let drive: { conflictBehavior: (typeof DRIVE_CONFLICT_BEHAVIORS)[number] } | undefined;
  if (isDrive) {
    if (contentId !== undefined) {
      return uploadError('contentId applies only to mail and event attachments, not drive files.');
    }
    // Refuse rather than clean: a trimmed or shortened name would land on, and with
    // replace overwrite, a file the caller did not name.
    if (
      cleanName !== name ||
      DRIVE_NAME_FORBIDDEN.test(name) ||
      name.endsWith('.') ||
      !isEncodable(name)
    ) {
      return uploadError(
        'name must be a plain file name: no " * : < > ? / \\ | characters, no leading or trailing spaces, not ending in "." and at most 255 characters, e.g. report.pdf.'
      );
    }
    const behavior = conflictBehavior ?? 'fail';
    if (!DRIVE_CONFLICT_BEHAVIORS.includes(behavior as never)) {
      return uploadError('conflictBehavior must be fail, replace or rename.');
    }
    drive = { conflictBehavior: behavior as (typeof DRIVE_CONFLICT_BEHAVIORS)[number] };
  } else if (conflictBehavior !== undefined) {
    return uploadError('conflictBehavior applies only to OneDrive/SharePoint folder targets.');
  }

  const identityFromRequest = Boolean(authManager?.isOAuthModeEnabled() || getRequestTokens());
  const requestToken = identityFromRequest
    ? (getRequestTokens()?.accessToken ??
      (await authManager?.getToken().catch(() => null)) ??
      undefined)
    : undefined;
  if (identityFromRequest && !requestToken) {
    return uploadError(
      'No Graph access token is available for this request, so no upload URL can be minted.'
    );
  }
  const accountModeError = await checkAccountParamInBearerMode(accountParam, authManager);
  if (accountModeError) return uploadError(accountModeError);

  let ticket: { id: string; expiresAtMs: number };
  try {
    const upload = {
      name: cleanName,
      contentType,
      ...(contentId ? { contentId } : {}),
      ...(drive ? { drive } : {}),
    };
    ticket = requestToken
      ? minting.store.mintUploadWithToken(target, requestToken, upload)
      : minting.store.mintUpload(target, accountParam, upload);
  } catch (error) {
    if (error instanceof TicketStoreFullError) return uploadError(error.message);
    throw error;
  }
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          uploadUrl: buildAttachmentUrl(minting.config, ticket.id),
          method: 'PUT',
          expiresAt: new Date(ticket.expiresAtMs).toISOString(),
          singleUse: true,
          maxBytes: MAX_UPLOAD_BYTES,
          name: cleanName,
          ...(drive && { conflictBehavior: drive.conflictBehavior }),
          note: 'PUT the raw file bytes with a Content-Length (e.g. curl -T <file> "<uploadUrl>"). Served by this server; valid for one upload until it expires.',
        }),
      },
    ],
  };
}

// A single mail or event attachment's bytes: the only /$value targets $select accepts.
const MAIL_EVENT_ATTACHMENT_VALUE =
  /^(?:\/me|\/users\/[^/]+|\/groups\/[^/]+)\/(?:messages|events)\/[^/]+\/attachments\/[^/]+\/\$value$/;

// Graph's answers that mean this token can't fetch the attachment: a mangled id (400), no
// access (403), or no such attachment (404). A URL minted anyway only fails later, as an empty
// file the agent can't explain (#830).
const UNFETCHABLE_ATTACHMENT_STATUSES = new Set([400, 403, 404]);

// Graph's codes for ids that name no attachment, mangled or just wrong. Other 400s and 404s,
// such as a mailbox that isn't enabled for the API, aren't fixed by copying the ids again.
function isWrongIdCode(code: string | undefined): boolean {
  return code !== undefined && (code.startsWith('ErrorInvalidId') || code === 'ErrorItemNotFound');
}

type AttachmentProbe =
  | { probe: DownloadProbe; fields: Record<string, unknown> }
  | { refusal: CallToolResult };

/**
 * Graph answers an attachment's /$value with application/octet-stream, so read the real name
 * and type from the attachment resource for the redemption route to serve, and name, size and
 * type for the caller to check. When Graph says the attachment can't be read, refuse instead of
 * minting. Any other failure is swallowed: the mint carries on as it did without a probe.
 */
async function probeAttachment(
  target: string,
  graphClient: Pick<GraphClient, 'makeRequest'>,
  accessToken: string,
  // True when the ticket keeps this same token: the redemption sends it again, so a 401 now
  // is a 401 then. A ticket that fetches a fresh token at redemption can still get through.
  ticketKeepsToken: boolean
): Promise<AttachmentProbe> {
  if (!MAIL_EVENT_ATTACHMENT_VALUE.test(target)) return { probe: {}, fields: {} };
  try {
    const meta = (await graphClient.makeRequest(
      `${target.slice(0, -'/$value'.length)}?$select=name,contentType,size`,
      { accessToken }
    )) as { name?: unknown; contentType?: unknown; size?: unknown } | null;
    return {
      probe: {
        ...(typeof meta?.contentType === 'string' && { probedContentType: meta.contentType }),
        ...(typeof meta?.name === 'string' && { probedName: meta.name }),
      },
      fields: {
        ...(typeof meta?.name === 'string' && { name: meta.name }),
        ...(typeof meta?.size === 'number' && { size: meta.size }),
        ...(typeof meta?.contentType === 'string' && { contentType: meta.contentType }),
      },
    };
  } catch (error) {
    if (
      error instanceof GraphApiError &&
      (UNFETCHABLE_ATTACHMENT_STATUSES.has(error.httpStatus) ||
        (error.httpStatus === 401 && ticketKeepsToken))
    ) {
      const idHint = isWrongIdCode(error.graphErrorCode)
        ? ' Check the ids in the target: copy them exactly as Graph returned them, including any trailing "=".'
        : '';
      return {
        refusal: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: `No download URL was made: ${error.message}${idHint}`,
              }),
            },
          ],
          isError: true,
          _meta: {
            http_status: error.httpStatus,
            ...(error.graphErrorCode ? { error_code: error.graphErrorCode } : {}),
          },
        },
      };
    }
    return { probe: {}, fields: {} };
  }
}

async function mintDownloadUrl(
  target: string,
  accountParam: string | undefined,
  authManager: AuthManager | undefined,
  // Given only for mail and event attachments: the client that checks the attachment and
  // reads its name and type.
  probeWith?: Pick<GraphClient, 'makeRequest'>,
  // Given for drive items, whose metadata the caller already read: the name and type for
  // the redemption route, and the fields to return next to the URL.
  known?: { probe: DownloadProbe; fields: Record<string, unknown> }
): Promise<CallToolResult | null> {
  const minting = getAttachmentMinting();
  if (!minting) return null;

  // When this request's Graph identity comes from the caller rather than from this
  // server's own token cache, the ticket keeps the token `download-bytes` would
  // have read with. Redemption arrives later with no Authorization header, so a
  // lookup in the cache would fetch as whatever account this server has cached:
  // ask under one identity, fetch under another.
  //
  // **Both halves of this predicate are load-bearing.** `isOAuthModeEnabled()`
  // is true only for MS365_MCP_OAUTH_TOKEN; it is *false* in plain `--http` bearer mode and in `--obo`, both of which still
  // run the tool inside a request context holding the caller's token (already
  // exchanged, under OBO). Every other token site in this file pairs these two
  // checks (see the `getRequestTokens()` guards below); this one must too.
  const identityFromRequest = Boolean(authManager?.isOAuthModeEnabled() || getRequestTokens());
  // getToken() throws rather than returning nothing, and the early mint sites sit
  // outside the tool's own try, so a throw here would surface as a protocol error.
  const requestToken = identityFromRequest
    ? (getRequestTokens()?.accessToken ??
      (await authManager?.getToken().catch(() => null)) ??
      undefined)
    : undefined;
  if (identityFromRequest && !requestToken) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error:
              'No Graph access token is available for this request, so no download URL can be minted. Use download-bytes.',
          }),
        },
      ],
      isError: true,
    };
  }

  // Validated here rather than left to the caller further down: the three
  // early mint sites return before the tool reaches its own account check, so
  // without this an unusable `account` would be baked into a ticket and only
  // surface as a 502 at redemption, long after the agent could act on it.
  const accountModeError = await checkAccountParamInBearerMode(accountParam, authManager);
  if (accountModeError) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: accountModeError }) }],
      isError: true,
    };
  }

  // The suffix checks at the call sites say nothing about what precedes the suffix, so a
  // fragment or a dot segment gets past them and resolves elsewhere once the path is
  // concatenated onto the Graph origin. Refuse rather than mint a ticket that names one
  // resource and fetches another.
  if (!isPlainGraphPath(target)) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error:
              'target must be a plain relative Graph path: no fragment, no query, no "." or ".." segments, and no percent-encoded separators.',
          }),
        },
      ],
      isError: true,
    };
  }

  // A server-account ticket is redeemed with this same lookup, so one that fails now (an
  // unknown account, several accounts and no default) fails then too, as a 502 the agent
  // can't explain. Refuse with the reason while the agent can still act on it.
  let accountToken: string | undefined;
  if (!requestToken && authManager) {
    try {
      accountToken = await authManager.getTokenForAccount(accountParam);
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: `No download URL was made: ${(error as Error).message}`,
            }),
          },
        ],
        isError: true,
      };
    }
  }

  // After the plain-path check, so a target whose checked and fetched paths diverge is
  // refused before Graph is asked about it, and with the token the ticket fetches with.
  const probeToken = requestToken ?? accountToken;
  const probed = known
    ? known
    : probeWith && probeToken
      ? await probeAttachment(target, probeWith, probeToken, Boolean(requestToken))
      : undefined;
  if (probed && 'refusal' in probed) return probed.refusal;
  const probe = probed?.probe ?? {};
  let ticket: { id: string; expiresAtMs: number };
  try {
    ticket = requestToken
      ? minting.store.mintWithToken(target, requestToken, undefined, probe)
      : minting.store.mint(target, accountParam, undefined, probe);
  } catch (error) {
    if (error instanceof TicketStoreFullError) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: error.message }) }],
        isError: true,
      };
    }
    throw error;
  }

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          downloadUrl: buildAttachmentUrl(minting.config, ticket.id),
          ...probed?.fields,
          expiresAt: new Date(ticket.expiresAtMs).toISOString(),
          singleUse: true,
          note: 'Served by this server, not by Microsoft Graph. Valid for one fetch until it expires.',
        }),
      },
    ],
  };
}

// A caller-settable Accept value, as zod. regex and max stay declarative (not .refine)
// so the published JSON schema carries pattern and maxLength. An empty string means unset.
function acceptValueSchema(): z.ZodTypeAny {
  return z
    .string()
    .max(ACCEPT_VALUE_MAX_LENGTH)
    .regex(ACCEPT_VALUE_PATTERN, ACCEPT_VALUE_ERROR)
    .optional();
}

// Optional Accept param shared by the byte-download utilities.
function acceptParamSchema(): z.ZodTypeAny {
  return acceptValueSchema().describe(
    'Optional Accept header. Set only when Graph asks for another format ' +
      '(transcript content: application/vnd.microsoft.graph.transcript+text).'
  );
}

// Re-checked in execute: execute can be reached without schema parsing (execute-tool).
// Returns the error result for an invalid value, undefined when accept is unset or valid.
function invalidAcceptResult(accept: unknown): CallToolResult | undefined {
  if (accept == null || (typeof accept === 'string' && isAcceptValue(accept))) {
    return undefined;
  }
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: ACCEPT_VALUE_ERROR }) }],
    isError: true,
  };
}

// Most entries one get-download-url or get-upload-url call takes. Every minted link holds a
// ticket slot until it is redeemed or expires, so one call stays well under MAX_LIVE_TICKETS.
const MAX_TRANSFER_ENTRIES = 20;

/**
 * Accept a list of entries under `listKey` in place of a single one, so an agent that moves
 * many files gets every link from one call instead of one call per file (#750). Each entry
 * runs through the single-entry execute unchanged, one after another, so every check applies
 * per entry. The result holds one item per entry: its link, or its error.
 */
function withTransferList(
  listKey: string,
  entryParams: (entry: unknown) => Record<string, unknown>,
  single: UtilityTool['execute']
): UtilityTool['execute'] {
  const listError = (message: string): CallToolResult => ({
    content: [{ type: 'text', text: JSON.stringify({ error: message }) }],
    isError: true,
  });
  return async (params, ctx) => {
    const list = params[listKey];
    if (list == null) return single(params, ctx);
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_TRANSFER_ENTRIES) {
      return listError(`${listKey} must be a list of 1 to ${MAX_TRANSFER_ENTRIES} entries.`);
    }
    // Clients send '' or null for an optional field they leave empty.
    const mixed = Object.keys(params).filter(
      (key) => key !== listKey && key !== 'account' && params[key] != null && params[key] !== ''
    );
    if (mixed.length > 0) {
      return listError(
        `With ${listKey}, give every other field inside its entries, not next to it (got ${mixed.join(', ')}).`
      );
    }
    const results: Record<string, unknown>[] = [];
    let failed = 0;
    for (const entry of list) {
      const entryInput = entryParams(entry);
      let result: CallToolResult;
      try {
        result = await single({ ...entryInput, account: params.account }, ctx);
      } catch (error) {
        // A throw would lose the links already minted for the entries before it
        const message = error instanceof Error ? error.message : String(error);
        result = {
          content: [{ type: 'text', text: JSON.stringify({ error: message || 'Failed.' }) }],
          isError: true,
        };
      }
      const text = result.content?.[0]?.type === 'text' ? result.content[0].text : '';
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      let entryFailed = result.isError === true;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        body = { error: text || 'No result.' };
        entryFailed = true;
      }
      if (entryFailed) failed++;
      results.push({
        target: entryInput.target,
        ...(entryInput.name !== undefined && { name: entryInput.name }),
        ...(body as Record<string, unknown>),
      });
    }
    return {
      content: [{ type: 'text', text: JSON.stringify({ results }) }],
      // For the audit log: how many links this call handed out
      _meta: { result_count: list.length - failed },
      ...(failed === list.length && { isError: true }),
    };
  };
}

// A files entry carries the fields of one upload and nothing else, so it cannot set account.
function uploadEntryParams(entry: unknown): Record<string, unknown> {
  if (typeof entry !== 'object' || entry === null) return {};
  const { target, name, contentType, contentId, conflictBehavior } = entry as Record<
    string,
    unknown
  >;
  return { target, name, contentType, contentId, conflictBehavior };
}

function downloadEntryParams(entry: unknown): Record<string, unknown> {
  return { target: entry };
}

export const UTILITY_TOOLS: readonly UtilityTool[] = [
  {
    name: 'get-upload-url',
    method: 'PUT',
    path: 'tool:get-upload-url',
    searchKeywords:
      'upload attachment attach file draft email attach file event large attachment send file out-of-band upload url upload onedrive file upload sharepoint file',
    description:
      'Mint a short-lived, single-use URL that this server serves for uploading a file as an attachment to a draft message or an event, or as a file in a OneDrive/SharePoint folder, so the bytes go straight from the caller to Microsoft Graph instead of passing as base64 through the agent context. target is the attachments collection of the item: /me/messages/{message-id}/attachments (a draft; create it first) or /me/events/{event-id}/attachments; or a drive folder: /me/drive/root, /me/drive/items/{folder-id}, /drives/{drive-id}/items/{folder-id}, /sites/{site-id}/drive/items/{folder-id}. PUT the raw file bytes to the returned uploadUrl with a Content-Length (e.g. curl -T file "<uploadUrl>"); the response confirms the upload. Up to 150 MB. Pass contentId to attach inline, e.g. a signature picture the HTML body shows with <img src="cid:<contentId>">. For a drive folder, conflictBehavior says what happens when the name is taken (default fail; contentId does not apply). Requires --enable-attachment-urls. Returns { uploadUrl, method, expiresAt, singleUse, maxBytes, name, conflictBehavior? }. For several files, pass files (up to 20 entries of target, name and the optional fields) instead: one call returns { results: [...] }, one item per entry with its uploadUrl or its error. The links expire minutes after minting, so start every upload right away, in parallel or in one command.',
    readOnlyHint: false,
    openWorldHint: true,
    buildSchema: (ctx) => {
      const entry = {
        target: z
          .string()
          .describe(
            'Attachments collection of a draft message or an event, e.g. /me/messages/{message-id}/attachments, /me/events/{event-id}/attachments, or /users/{user-id}/messages/{message-id}/attachments for another mailbox. Or a OneDrive/SharePoint folder: /me/drive/root, /me/drive/items/{folder-id}, /drives/{drive-id}/items/{folder-id}, /sites/{site-id}/drive/items/{folder-id}.'
          ),
        name: z
          .string()
          .describe(
            'File name as it will be stored, e.g. report.pdf: the attachment name, or the file name in the drive folder.'
          ),
        contentType: z
          .string()
          .optional()
          .describe(
            'MIME type of the file, e.g. application/pdf. Defaults to application/octet-stream.'
          ),
        contentId: contentIdSchema,
        conflictBehavior: z
          .enum(DRIVE_CONFLICT_BEHAVIORS)
          .optional()
          .describe(
            'Drive folder targets only: what happens when the folder already has a file with this name. fail (default), replace, or rename.'
          ),
      };
      const schema: Record<string, z.ZodTypeAny> = {
        ...entry,
        // Optional so that files can stand in for them; execute still requires one form.
        target: entry.target.optional(),
        name: entry.name.optional(),
        files: z
          .array(z.object(entry))
          .min(1)
          .max(MAX_TRANSFER_ENTRIES)
          .optional()
          .describe(
            `Several files at once, instead of target and name: up to ${MAX_TRANSFER_ENTRIES} entries, each with the fields of a single upload.`
          ),
      };
      if (ctx.multiAccount) {
        schema['account'] = z
          .string()
          .optional()
          .describe(
            'Account to use when multiple Microsoft accounts are configured. Required when multiple accounts exist (see list-accounts).'
          );
      }
      return schema;
    },
    execute: withTransferList('files', uploadEntryParams, async (params, { authManager }) => {
      const target = params.target;
      const name = params.name;
      if (typeof target !== 'string' || target.length === 0) {
        return uploadError('target is required and must be a non-empty string.');
      }
      if (typeof name !== 'string' || name.length === 0) {
        return uploadError('name is required and must be a non-empty string.');
      }
      const contentType =
        typeof params.contentType === 'string' && params.contentType.length > 0
          ? params.contentType
          : 'application/octet-stream';
      return mintUploadUrl(
        target,
        name,
        contentType,
        params.account as string | undefined,
        authManager,
        optionalContentId(params.contentId),
        params.conflictBehavior === '' ? undefined : params.conflictBehavior
      );
    }),
  },
  {
    name: 'upload-attachment-from-file',
    method: 'POST',
    path: 'tool:upload-attachment-from-file',
    searchKeywords:
      'attach local file upload file from disk attach file path draft email attach file event attachment without base64',
    description:
      'Attach a local file on the server to a draft message or an event, read straight from disk instead of passing as base64 through the agent context. target is the attachments collection, e.g. /me/messages/{message-id}/attachments or /me/events/{event-id}/attachments. Files up to 150 MB; the server picks an inline upload or an upload session by size. filePath must be absolute and inside a directory listed in MS365_MCP_UPLOAD_DIRS. stdio mode, or HTTP with --http-local-file-tools.',
    readOnlyHint: false,
    openWorldHint: true,
    stdioOnly: true,
    enabled: () => getUploadDirs().length > 0,
    buildSchema: (ctx) => {
      const schema: Record<string, z.ZodTypeAny> = {
        target: z
          .string()
          .describe(
            'Attachments collection of a draft message or an event, e.g. /me/messages/{message-id}/attachments, /me/events/{event-id}/attachments, or /users/{user-id}/messages/{message-id}/attachments for another mailbox.'
          ),
        filePath: z
          .string()
          .describe(
            "Absolute path of the file on the server's filesystem, e.g. /Users/me/documents/invitation.pdf. Must be inside a directory the server allows uploads from."
          ),
        name: z
          .string()
          .optional()
          .describe(
            'Attachment file name as the recipient will see it. Defaults to the file name of filePath.'
          ),
        contentType: z
          .string()
          .optional()
          .describe(
            'MIME type of the file, e.g. application/pdf. Defaults to application/octet-stream.'
          ),
        contentId: contentIdSchema,
      };
      if (ctx.multiAccount) {
        schema['account'] = z
          .string()
          .optional()
          .describe(
            'Account to use when multiple Microsoft accounts are configured. Required when multiple accounts exist (see list-accounts).'
          );
      }
      return schema;
    },
    execute: async (params, { graphClient, authManager }) => {
      const target = params.target;
      const filePath = params.filePath;
      const accountParam = params.account as string | undefined;
      if (typeof target !== 'string' || target.length === 0) {
        return uploadError('target is required and must be a non-empty string.');
      }
      if (typeof filePath !== 'string' || filePath.length === 0) {
        return uploadError('filePath is required and must be a non-empty string.');
      }
      if (!UPLOAD_TARGET.test(target) || !isPlainGraphPath(target)) {
        return uploadError(UPLOAD_TARGET_ERROR);
      }
      const contentType =
        typeof params.contentType === 'string' && params.contentType.length > 0
          ? params.contentType
          : 'application/octet-stream';
      if (!UPLOAD_CONTENT_TYPE.test(contentType)) {
        return uploadError('contentType must be a MIME type such as application/pdf.');
      }
      const contentId = optionalContentId(params.contentId);
      if (contentId !== undefined && !UPLOAD_CONTENT_ID.test(contentId)) {
        return uploadError(UPLOAD_CONTENT_ID_ERROR);
      }
      const name = cleanAttachmentName(
        typeof params.name === 'string' && params.name.trim().length > 0
          ? params.name
          : path.basename(filePath)
      );
      if (!name) return uploadError('name is required.');

      let file: UploadFile;
      try {
        file = await openUploadFile(filePath, getUploadDirs());
      } catch (error) {
        return uploadError((error as Error).message);
      }
      try {
        if (file.size === 0) return uploadError('The file is empty.');
        if (file.size > MAX_UPLOAD_BYTES) {
          return uploadError(
            `The file is ${file.size} bytes; the largest attachment is ${MAX_UPLOAD_BYTES} bytes.`
          );
        }
        const accountModeError = await checkAccountParamInBearerMode(accountParam, authManager);
        if (accountModeError) return uploadError(accountModeError);
        let accountAccessToken: string | undefined;
        if (authManager && !authManager.isOAuthModeEnabled() && !getRequestTokens()) {
          accountAccessToken = await authManager.getTokenForAccount(accountParam);
        }
        const created = await uploadAttachment(
          graphClient,
          {
            target,
            name,
            contentType,
            size: file.size,
            accessToken: accountAccessToken,
            contentId,
          },
          // end pins the read to the size that was declared, should the file grow meanwhile
          file.handle.createReadStream({
            autoClose: false,
            highWaterMark: 1024 * 1024,
            end: file.size - 1,
          })
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                name,
                size: file.size,
                ...(created.id ? { id: created.id } : {}),
              }),
            },
          ],
        };
      } catch (error) {
        const metadata = thrownErrorAuditFields(error);
        return {
          ...uploadError((error as Error).message),
          ...(Object.keys(metadata).length > 0 ? { _meta: metadata } : {}),
        };
      } finally {
        await file.handle.close();
      }
    },
  },
  {
    name: 'parse-teams-url',
    method: 'POST',
    path: 'tool:parse-teams-url',
    description:
      'Converts any Teams meeting URL format (short /meet/, full /meetup-join/, or recap ?threadId=) into a standard joinWebUrl. Use this before list-online-meetings when the user provides a recap or short URL.',
    readOnlyHint: true,
    openWorldHint: false,
    buildSchema: () => ({
      url: z.string().describe('Teams meeting URL in any format'),
    }),
    execute: async (params) => {
      const url = params.url;
      if (typeof url !== 'string') {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: 'url is required.' }) }],
          isError: true,
        };
      }
      try {
        const joinWebUrl = parseTeamsUrl(url);
        return { content: [{ type: 'text', text: joinWebUrl }] };
      } catch (error) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: (error as Error).message }) }],
          isError: true,
        };
      }
    },
  },
  {
    name: 'read-mail-text',
    meOnly: true,
    method: 'GET',
    path: 'tool:read-mail-text',
    searchKeywords:
      'triage inbox skim many emails at once without quoted history signature footer tracking links',
    description:
      'Triage view of up to 20 mail messages at once, as text with the bulk junk removed: invisible padding, image placeholders and quoted reply history (forwards, and replies written between or under ">" lines, keep theirs). Links are kept: Safe Links, Proofpoint and Google redirects are unwrapped to the real address and tracking parameters (utm_* and similar) dropped; only an address still over 300 characters (a tracking redirect) is shortened to \u27e6link: domain\u27e7. Everything else (signatures, footers, whitespace) is left as the message has it; line endings become \\n and \u27e6 \u27e7 in the body itself appear as [ ]. Use get-mail-message for the raw body or the quoted thread. Give messageIds (up to 20), or search or filter to find messages across all folders (Sent, Drafts and Deleted included), or folderId with optional top and filter or search for the newest messages in one folder. A folderId such as inbox does not cover its subfolders: omit it to find a message wherever it was filed. Each message text is cut to maxChars characters (default 3,000; marked truncated: true): pass a larger maxChars, up to 300,000, for the whole of a long message; a body over 300,000 characters is cleaned only that far. The to and cc lists keep the first maxRecipients addresses each (default 10, up to 500; 0 lists none), and toMore/ccMore, present only when addresses were left out, give how many; get-mail-message with select toRecipients,ccRecipients gives them all. If the whole result would exceed the server limit (MS365_MCP_READ_MAIL_TEXT_MAX_CHARS, default 80000) the call fails, listing the largest messages, instead of returning part of it. Returns [{ id, from, to, toMore?, cc, ccMore?, subject, received, hasAttachments, text, chars, truncated }], or { messages: [...], more: true, "@odata.nextLink": ... } when more matches exist (pass @odata.nextLink as skiptoken for the next page).',
    readOnlyHint: true,
    openWorldHint: true,
    buildSchema: (ctx) => {
      const schema: Record<string, z.ZodTypeAny> = {
        messageIds: z
          .array(z.string())
          .max(MAIL_TEXT_MAX_IDS)
          .optional()
          .describe(
            `Ids of the messages to read (max ${MAIL_TEXT_MAX_IDS}). Give messageIds or folderId, not both.`
          ),
        folderId: z
          .string()
          .optional()
          .describe(
            'Read only this folder, without its subfolders: a well-known name (inbox, sentitems, drafts, archive, deleteditems, junkemail) or a folder id. Omit it to search or filter across all folders.'
          ),
        top: z
          .number()
          .int()
          .min(1)
          .max(MAIL_TEXT_MAX_TOP)
          .optional()
          .describe(
            `Without messageIds: how many messages (default and max ${MAIL_TEXT_MAX_TOP}).`
          ),
        filter: z
          .string()
          .optional()
          .describe(
            "Without messageIds: OData $filter, e.g. receivedDateTime ge 2026-10-01T00:00:00Z and from/emailAddress/address eq 'a@example.com'. Without orderby, Graph returns filtered messages oldest first."
          ),
        orderby: z
          .string()
          .optional()
          .describe(
            'Without messageIds: OData $orderby, e.g. receivedDateTime desc. With filter, Graph requires every orderby property to appear in filter first (e.g. start filter with receivedDateTime ge ...). Cannot combine with search (search already orders newest first).'
          ),
        search: z
          .string()
          .optional()
          .describe(
            'Without messageIds: KQL search, newest first, e.g. from:paul subject:"quarterly report" (quoting is normalised as for list-mail-messages). Graph cannot combine it with filter or orderby.'
          ),
        skiptoken: z.string().optional().describe(SKIPTOKEN_PARAM_DESCRIPTION),
        maxChars: z
          .number()
          .int()
          .min(1)
          .max(MAIL_TEXT_MAX_INPUT_CHARS)
          .optional()
          .describe(
            'Cut each message text to this many characters (marked truncated). Default 3,000; pass up to 300,000 for the whole of a long message (a body over 300,000 characters is cleaned only that far, also marked truncated).'
          ),
        maxRecipients: z
          .number()
          .int()
          .min(0)
          .max(MAIL_TEXT_MAX_RECIPIENTS)
          .optional()
          .describe(
            `Keep this many to and cc addresses each; toMore/ccMore, present only when addresses were left out, give how many. Default ${MAIL_TEXT_DEFAULT_MAX_RECIPIENTS}, up to ${MAIL_TEXT_MAX_RECIPIENTS}; 0 lists none.`
          ),
      };
      if (ctx.multiAccount) {
        schema['account'] = z
          .string()
          .optional()
          .describe(
            'Account to use when multiple Microsoft accounts are configured. Required when multiple accounts exist (see list-accounts).'
          );
      }
      return schema;
    },
    execute: async (params, { graphClient, authManager }) => {
      const fail = (error: string): CallToolResult => ({
        content: [{ type: 'text', text: JSON.stringify({ error }) }],
        isError: true,
      });
      // Discovery mode's execute-tool passes raw parameters (no zod), so validate here.
      const invalid = validateMailTextArgs(params);
      if (invalid) return fail(invalid);
      const ids = params.messageIds as string[] | undefined;
      const folderId = params.folderId as string | undefined;
      const top = params.top as number | undefined;
      const filter = params.filter as string | undefined;
      const orderby = params.orderby as string | undefined;
      const search = params.search as string | undefined;
      const skiptoken = params.skiptoken as string | undefined;
      const maxChars = (params.maxChars as number | undefined) ?? MAIL_TEXT_DEFAULT_MAX_CHARS;
      const maxRecipients =
        (params.maxRecipients as number | undefined) ?? MAIL_TEXT_DEFAULT_MAX_RECIPIENTS;
      const accountParam = params.account as string | undefined;
      const envLimit = Number(process.env.MS365_MCP_READ_MAIL_TEXT_MAX_CHARS);
      const limit =
        Number.isInteger(envLimit) && envLimit > 0
          ? envLimit
          : MAIL_TEXT_DEFAULT_MAX_RESPONSE_CHARS;
      try {
        const accountModeError = await checkAccountParamInBearerMode(accountParam, authManager);
        if (accountModeError) return fail(accountModeError);
        let accessToken: string | undefined;
        if (authManager && !authManager.isOAuthModeEnabled() && !getRequestTokens()) {
          accessToken = await authManager.getTokenForAccount(accountParam);
        }
        const requestJson = async (
          endpoint: string,
          options: { method?: string; body?: string; headers?: Record<string, string> }
        ): Promise<{ error?: CallToolResult; data?: Record<string, unknown> }> => {
          const response = await graphClient.graphRequest(endpoint, {
            ...options,
            accessToken,
            forceJsonOutput: true,
          });
          // graphRequest returns Graph HTTP errors as { isError: true }: pass them on.
          if (response?.isError) return { error: response as CallToolResult };
          const text = response?.content?.[0]?.text;
          try {
            return { data: JSON.parse(typeof text === 'string' ? text : '') };
          } catch {
            return { error: fail('Unexpected non-JSON response from Microsoft Graph.') };
          }
        };

        let entries: Array<MailTextEntry | { id: string; error: string }>;
        let nextLink: string | undefined;
        if (ids !== undefined) {
          // One $batch for all ids; each sub-request asks Graph for a text body.
          const requests = ids.map((id, i) => ({
            id: String(i),
            method: 'GET',
            url: `/me/messages/${encodeURIComponent(id)}?$select=${MAIL_TEXT_SELECT}`,
            headers: { Prefer: PREFER_TEXT_BODY },
          }));
          const r = await requestJson('/$batch', {
            method: 'POST',
            body: JSON.stringify({ requests }),
            headers: { 'Content-Type': 'application/json' },
          });
          if (r.error) return r.error;
          const responses = (r.data?.responses ?? []) as Array<{
            id: string;
            status: number;
            body?: GraphMessage & { error?: { code?: string; message?: string } };
          }>;
          const byId = new Map(responses.map((x) => [x.id, x]));
          entries = ids.map((id, i) => {
            const x = byId.get(String(i));
            if (!x) return { id, error: 'no response' };
            if (x.status !== 200) {
              const e = x.body?.error;
              return {
                id,
                error:
                  x.status === 404
                    ? 'not found'
                    : `${e?.code ?? x.status}: ${e?.message ?? ''}`.trim(),
              };
            }
            return toMailTextEntry(x.body ?? {}, maxChars, maxRecipients);
          });
        } else {
          const queryParams: Record<string, string> = {
            $select: MAIL_TEXT_SELECT,
            $top: String(top ?? MAIL_TEXT_MAX_TOP),
          };
          if (filter !== undefined) queryParams['$filter'] = filter;
          if (orderby !== undefined) queryParams['$orderby'] = orderby.trim();
          if (search !== undefined) {
            // The same KQL quoting repair list-mail-messages gets.
            queryParams['$search'] = search;
            const searchError = normalizeSearchQueryParam(
              queryParams,
              '/me/mailFolders/{mailFolder-id}/messages',
              'read-mail-text'
            );
            if (searchError) return searchError;
          }
          if (skiptoken !== undefined) {
            queryParams['$skiptoken'] = skiptoken;
            const skiptokenError = normalizeSkiptokenQueryParam(queryParams, 'read-mail-text');
            if (skiptokenError) return skiptokenError;
          }
          const base =
            folderId === undefined ? '/me' : `/me/mailFolders/${encodeURIComponent(folderId)}`;
          const r = await requestJson(`${base}/messages?${new URLSearchParams(queryParams)}`, {
            headers: { Prefer: PREFER_TEXT_BODY },
          });
          if (r.error) return r.error;
          entries = ((r.data?.value ?? []) as GraphMessage[]).map((m) =>
            toMailTextEntry(m, maxChars, maxRecipients)
          );
          const rawNext = r.data?.['@odata.nextLink'];
          if (typeof rawNext === 'string' && rawNext.length > 0) {
            nextLink = rawNext;
          }
        }
        const payload =
          nextLink !== undefined
            ? { messages: entries, more: true, '@odata.nextLink': nextLink }
            : entries;
        const text = JSON.stringify(payload);
        if (text.length > limit) return fail(oversizeError(entries, text.length, limit));
        return { content: [{ type: 'text', text }] };
      } catch (error) {
        return fail((error as Error).message);
      }
    },
  },
  {
    name: 'download-bytes',
    method: 'GET',
    path: 'tool:download-bytes',
    description:
      'Download binary content from Microsoft Graph and return it as base64. Single tool for any binary read: drive file content, mail attachment, profile photo, Teams hosted content, meeting recording. Returns { contentType, encoding: "base64", contentLength, contentBytes }. For large drive/SharePoint file content, prefer get-download-url, which returns a pre-authenticated URL to stream bytes out-of-band instead of base64 through the agent context. With --enable-attachment-urls in HTTP mode, also prefer get-download-url for document reads from authenticated byte endpoints. With the server\'s blob output on, the bytes come back as a file resource instead (capped by the server\'s download limit); pass fileName to name it.',
    readOnlyHint: true,
    openWorldHint: true,
    buildSchema: (ctx) => {
      const schema: Record<string, z.ZodTypeAny> = {
        target: z
          .string()
          .describe(
            'Relative Microsoft Graph path starting with "/". Common paths: ' +
              '/drives/{drive-id}/items/{driveItem-id}/content (drive file content); ' +
              '/me/messages/{message-id}/attachments/{attachment-id}/$value (mail attachment, list-mail-attachments returns the IDs); ' +
              '/me/photo/$value or /users/{user-id}/photo/$value (profile photo); ' +
              '/chats/{chat-id}/messages/{chatMessage-id}/hostedContents/{chatMessageHostedContent-id}/$value (Teams chat hosted content, list-chat-message-hosted-contents returns the IDs); ' +
              '/teams/{team-id}/channels/{channel-id}/messages/{chatMessage-id}/hostedContents/{chatMessageHostedContent-id}/$value (Teams channel hosted content). ' +
              'For meeting recordings, use get-meeting-recording-content where available; Microsoft Graph returns authenticated recording bytes, not a pre-authenticated download URL.'
          ),
        fileName: z
          .string()
          .optional()
          .describe(
            'Name of the file, used as the last segment of the returned resource URI when the server runs with blob output. Optional.'
          ),
        accept: acceptParamSchema(),
      };
      if (ctx.multiAccount) {
        schema['account'] = z
          .string()
          .optional()
          .describe(
            'Account to use when multiple Microsoft accounts are configured. Required when multiple accounts exist (see list-accounts).'
          );
      }
      return schema;
    },
    execute: async (params, { graphClient, authManager, userFields }) => {
      const target = params.target;
      const accountParam = params.account as string | undefined;
      if (typeof target !== 'string' || target.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: 'target is required and must be a non-empty string.' }),
            },
          ],
          isError: true,
        };
      }
      if (!target.startsWith('/')) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error:
                  'target must be a relative Microsoft Graph path starting with "/", e.g. /me/photo/$value or /drives/{drive-id}/items/{driveItem-id}/content. Absolute URLs are not accepted; if you have an @microsoft.graph.downloadUrl, use the equivalent /content or /$value path instead (Graph 302-redirects to the same bytes).',
              }),
            },
          ],
          isError: true,
        };
      }
      const alteredTarget = unalteredTargetError(target);
      if (alteredTarget) return alteredTarget;
      const restrictedTarget = userProfilePassthroughError(target, userFields);
      if (restrictedTarget) return restrictedTarget;
      const acceptError = invalidAcceptResult(params.accept);
      if (acceptError) return acceptError;
      const accept = params.accept as string | undefined;
      try {
        const accountModeError = await checkAccountParamInBearerMode(accountParam, authManager);
        if (accountModeError) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: accountModeError }) }],
            isError: true,
          };
        }
        let accountAccessToken: string | undefined;
        if (authManager && !authManager.isOAuthModeEnabled() && !getRequestTokens()) {
          accountAccessToken = await authManager.getTokenForAccount(accountParam);
        }
        // This tool's contract is the bytes, base64-encoded, whatever Graph says the
        // type is. forceBinary makes the client read the body with arrayBuffer() for
        // every Content-Type; without it only the isBinaryContentType allowlist is
        // read raw, and an application/msword or application/rtf attachment is
        // decoded as UTF-8 text with every invalid sequence replaced by U+FFFD —
        // unrecoverable. rawResponse is kept for the JSON-body case (issue #546) but
        // is not reached while forceBinary is set.
        // With blob output on, the same bytes come back as a file resource, capped like
        // the typed file tools.
        const blob = isBlobOutputEnabled()
          ? {
              maxBytes: getBlobMaxBytes(),
              blobOutput: {
                fileName: typeof params.fileName === 'string' ? params.fileName : undefined,
              },
            }
          : {};
        return await graphClient.graphRequest(target, {
          accessToken: accountAccessToken,
          rawResponse: true,
          forceBinary: true,
          ...blob,
          ...(accept ? { headers: { Accept: accept } } : {}),
        });
      } catch (error) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: (error as Error).message }) }],
          isError: true,
        };
      }
    },
  },
  {
    name: 'download-bytes-to-file',
    method: 'GET',
    path: 'tool:download-bytes-to-file',
    searchKeywords:
      'save to disk save to file write file to disk save attachment to disk save recording to disk write bytes to local file output path',
    // Front-loaded on purpose: the discovery search index caps a tool's
    // description at ~40 tokens, so the OneDrive/SharePoint guidance below
    // sits past the cap. That keeps the hint for the reading LLM while letting
    // get-download-url own the high-signal "drive"/"sharepoint" search terms.
    description:
      'Write authenticated Microsoft Graph byte content to a local file on the server, returning { path, contentType, bytesWritten } instead of base64. An out-of-band way to save mail attachments and meeting recordings. With --enable-attachment-urls in HTTP mode, prefer get-download-url to hand their bytes to an external downloader or converter. Also handles profile photos and Teams hosted content. Writes to an absolute outputPath and never overwrites an existing file. stdio mode, or HTTP with --http-local-file-tools. For OneDrive or SharePoint file content, get-download-url is preferred — it returns a pre-authenticated URL for fully out-of-band download without the server fetching the bytes.',
    // Writes to the local disk, so clients must not see it as read-only. It only
    // creates new files, and it only reads from Microsoft 365, so --read-only keeps it.
    readOnlyHint: false,
    destructiveHint: false,
    allowedInReadOnly: true,
    openWorldHint: true,
    stdioOnly: true,
    buildSchema: (ctx) => {
      const schema: Record<string, z.ZodTypeAny> = {
        target: z
          .string()
          .describe(
            'Relative Microsoft Graph path starting with "/". Common paths: ' +
              '/drives/{drive-id}/items/{driveItem-id}/content (drive file content); ' +
              '/me/messages/{message-id}/attachments/{attachment-id}/$value (mail attachment, list-mail-attachments returns the IDs); ' +
              '/me/photo/$value or /users/{user-id}/photo/$value (profile photo); ' +
              '/chats/{chat-id}/messages/{chatMessage-id}/hostedContents/{chatMessageHostedContent-id}/$value (Teams chat hosted content, list-chat-message-hosted-contents returns the IDs); ' +
              '/teams/{team-id}/channels/{channel-id}/messages/{chatMessage-id}/hostedContents/{chatMessageHostedContent-id}/$value (Teams channel hosted content). ' +
              'For meeting recordings, use get-meeting-recording-content where available; Microsoft Graph returns authenticated recording bytes, not a pre-authenticated download URL.'
          ),
        outputPath: z
          .string()
          .describe(
            "Absolute path on the server's filesystem where the bytes are written, e.g. /Users/me/downloads/invoice.pdf. Must be absolute; relative paths are rejected. The parent directory must already exist, and an existing file is never overwritten (the call errors if outputPath already exists)."
          ),
        accept: acceptParamSchema(),
      };
      if (ctx.multiAccount) {
        schema['account'] = z
          .string()
          .optional()
          .describe(
            'Account to use when multiple Microsoft accounts are configured. Required when multiple accounts exist (see list-accounts).'
          );
      }
      return schema;
    },
    execute: async (params, { graphClient, authManager, userFields }) => {
      const target = params.target;
      const outputPath = params.outputPath;
      const accountParam = params.account as string | undefined;
      if (typeof target !== 'string' || target.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: 'target is required and must be a non-empty string.' }),
            },
          ],
          isError: true,
        };
      }
      if (!target.startsWith('/')) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error:
                  'target must be a relative Microsoft Graph path starting with "/", e.g. /me/photo/$value or /drives/{drive-id}/items/{driveItem-id}/content. Absolute URLs are not accepted; if you have an @microsoft.graph.downloadUrl, use the equivalent /content or /$value path instead (Graph 302-redirects to the same bytes).',
              }),
            },
          ],
          isError: true,
        };
      }
      if (typeof outputPath !== 'string' || outputPath.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: 'outputPath is required and must be a non-empty string.',
              }),
            },
          ],
          isError: true,
        };
      }
      const alteredTarget = unalteredTargetError(target);
      if (alteredTarget) return alteredTarget;
      const restrictedTarget = userProfilePassthroughError(target, userFields);
      if (restrictedTarget) return restrictedTarget;
      const acceptError = invalidAcceptResult(params.accept);
      if (acceptError) return acceptError;
      const accept = params.accept as string | undefined;
      if (!path.isAbsolute(outputPath)) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: `outputPath must be an absolute path, e.g. /Users/me/downloads/file.ext. Received: ${outputPath}`,
              }),
            },
          ],
          isError: true,
        };
      }
      // downloadToFile's wx is the real no-overwrite guard; this just gives a
      // friendlier "already exists" error before we bother calling Graph.
      let fileExists = false;
      try {
        await access(outputPath);
        fileExists = true;
      } catch {
        // ENOENT (and any other access error) means the file isn't readable/there;
        // let the write attempt surface the real problem.
      }
      if (fileExists) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: `file already exists at ${outputPath}` }),
            },
          ],
          isError: true,
        };
      }
      try {
        const accountModeError = await checkAccountParamInBearerMode(accountParam, authManager);
        if (accountModeError) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: accountModeError }) }],
            isError: true,
          };
        }
        let accountAccessToken: string | undefined;
        if (authManager && !authManager.isOAuthModeEnabled() && !getRequestTokens()) {
          accountAccessToken = await authManager.getTokenForAccount(accountParam);
        }
        // Stream to disk instead of buffering: makeRequest holds the whole file
        // in memory as base64, which dies on big recordings (V8 max string length).
        const result = await graphClient.downloadToFile(target, outputPath, {
          accessToken: accountAccessToken,
          ...(accept ? { headers: { Accept: accept } } : {}),
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                path: outputPath,
                contentType: result.contentType,
                bytesWritten: result.contentLength,
              }),
            },
          ],
          // response_bytes must describe the file written, not this receipt.
          // Streaming to disk means the payload never appears in the response,
          // so without this the most extraction-shaped tool in the server would
          // audit a 250MB download at the size of an error message.
          _meta: {
            ...(result.httpStatus !== undefined ? { http_status: result.httpStatus } : {}),
            ...(typeof result.contentLength === 'number'
              ? { response_bytes: result.contentLength }
              : {}),
          },
        };
      } catch (error) {
        const metadata = thrownErrorAuditFields(error);
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: (error as Error).message }) }],
          isError: true,
          ...(Object.keys(metadata).length > 0 ? { _meta: metadata } : {}),
        };
      }
    },
  },
  {
    name: 'get-download-url',
    method: 'GET',
    path: 'tool:get-download-url',
    searchKeywords:
      'download file download drive file download onedrive file sharepoint file download large drive file large sharepoint file large file out-of-band download pre-authenticated url',
    description:
      'Resolve a short-lived, pre-authenticated download URL for Microsoft Graph binary content that exposes one (drive/SharePoint file content). The returned URL streams the bytes with NO Authorization header, so the client can fetch it straight to disk (e.g. curl) without round-tripping base64 through the agent context. Prefer this over download-bytes for any file above a few KB or any bulk download. Returns { downloadUrl, name?, size?, contentType? }. Mail file attachments (/messages/{id}/attachments/{id}/$value), meeting recordings and other $value byte endpoints have no pre-authenticated URL from Graph itself, but call this tool for them anyway: a server running with --enable-attachment-urls mints its own single-use URL for them, and one without it answers with the reason and points at download-bytes. With --enable-attachment-urls, drive files get a short single-use URL from this server as well, instead of the long one from Graph. For several files, pass targets (up to 20) instead of target: one call returns { results: [...] }, one item per target with its downloadUrl or its error. Server-minted links expire minutes after minting, so start every download right away, in parallel or in one command.',
    readOnlyHint: true,
    openWorldHint: true,
    buildSchema: (ctx) => {
      const schema: Record<string, z.ZodTypeAny> = {
        // Optional so that targets can stand in for it; execute still requires one form.
        target: z
          .string()
          .optional()
          .describe(
            'Relative Microsoft Graph path starting with "/". Either a driveItem content path or the item path itself, e.g. ' +
              '/drives/{drive-id}/items/{driveItem-id}/content, /me/drive/items/{driveItem-id}/content, ' +
              'or /sites/{site-id}/drive/items/{driveItem-id}. ' +
              'A trailing /content is optional and is stripped automatically for drive items. Mail attachment $value paths and meeting recordings are accepted on a server running with --enable-attachment-urls.'
          ),
        targets: z
          .array(z.string())
          .min(1)
          .max(MAX_TRANSFER_ENTRIES)
          .optional()
          .describe(
            `Several files at once, instead of target: up to ${MAX_TRANSFER_ENTRIES} paths, each of the form target takes.`
          ),
      };
      if (ctx.multiAccount) {
        schema['account'] = z
          .string()
          .optional()
          .describe(
            'Account to use when multiple Microsoft accounts are configured. Required when multiple accounts exist (see list-accounts).'
          );
      }
      return schema;
    },
    execute: withTransferList('targets', downloadEntryParams, async (params, context) => {
      const { graphClient, authManager, userFields } = context;
      const target = params.target;
      const accountParam = params.account as string | undefined;
      if (typeof target !== 'string' || target.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: 'target is required and must be a non-empty string.' }),
            },
          ],
          isError: true,
        };
      }
      if (!target.startsWith('/')) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error:
                  'target must be a relative Microsoft Graph path starting with "/", e.g. /drives/{drive-id}/items/{driveItem-id}/content.',
              }),
            },
          ],
          isError: true,
        };
      }
      const alteredTarget = unalteredTargetError(target);
      if (alteredTarget) return alteredTarget;
      const restrictedTarget = userProfilePassthroughError(target, userFields);
      if (restrictedTarget) return restrictedTarget;
      // Normalize: separate any query string and strip trailing slashes so the /content and
      // /$value suffix checks are robust to e.g. "/content/" or "/content?select=id".
      const queryIdx = target.indexOf('?');
      if (queryIdx >= 0) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error:
                  'target must not include query parameters. Pass the drive item /content path or item metadata path without $select, $expand, or other query options.',
              }),
            },
          ],
          isError: true,
        };
      }
      const pathPart = target.replace(/\/+$/, '');
      // Mail/event attachments expose no pre-authenticated download URL in Graph; bytes come
      // only from base64 contentBytes or the authenticated /$value endpoint (use download-bytes).
      // Match only real Graph mail/calendar attachment resources so driveItem path addressing
      // with folders named messages/events/attachments is not falsely rejected.
      if (
        /^(\/me|\/users\/[^/]+)\/messages\/[^/]+\/attachments\//.test(pathPart) ||
        /^(\/me|\/users\/[^/]+)\/events\/[^/]+\/attachments\//.test(pathPart) ||
        /^\/groups\/[^/]+\/messages\/[^/]+\/attachments\//.test(pathPart) ||
        /^\/groups\/[^/]+\/events\/[^/]+\/attachments\//.test(pathPart)
      ) {
        if (getAttachmentMinting() && !pathPart.endsWith('/$value')) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error:
                    'Only the /$value byte endpoint can be minted a download URL: end target with /$value, e.g. /me/messages/{message-id}/attachments/{attachment-id}/$value. The attachment resource itself returns JSON with base64 contentBytes.',
                }),
              },
            ],
            isError: true,
          };
        }
        const minted = await mintDownloadUrl(pathPart, accountParam, authManager, graphClient);
        if (minted) return minted;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error:
                  'Mail and calendar event attachments do not expose a pre-authenticated download URL. Use download-bytes for small attachments.',
              }),
            },
          ],
          isError: true,
        };
      }
      // Recording content endpoints return authenticated bytes, not a pre-authenticated URL.
      if (
        /^(\/me|\/users\/[^/]+)\/onlineMeetings\/[^/]+\/recordings\/[^/]+(?:\/content)?$/.test(
          pathPart
        ) ||
        /^\/communications\/calls\/[^/]+\/recordings\/[^/]+(?:\/content)?$/.test(pathPart)
      ) {
        if (getAttachmentMinting() && !pathPart.endsWith('/content')) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error:
                    'Only the /content byte endpoint can be minted a download URL: end target with /content, e.g. /me/onlineMeetings/{meeting-id}/recordings/{recording-id}/content.',
                }),
              },
            ],
            isError: true,
          };
        }
        const minted = await mintDownloadUrl(pathPart, accountParam, authManager);
        if (minted) return minted;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error:
                  'Meeting recordings do not expose a pre-authenticated download URL. Use download-bytes for small recordings or get-meeting-recording-content where available.',
              }),
            },
          ],
          isError: true,
        };
      }
      // Other /$value byte endpoints (profile photo, Teams hosted content) likewise have no URL.
      if (pathPart.endsWith('/$value')) {
        const minted = await mintDownloadUrl(pathPart, accountParam, authManager);
        if (minted) return minted;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error:
                  '$value byte endpoints do not expose a pre-authenticated download URL. Use download-bytes to read these bytes.',
              }),
            },
          ],
          isError: true,
        };
      }
      const isDriveItemById =
        /^\/drives\/[^/]+\/items\/[^/]+(?:\/content)?$/.test(pathPart) ||
        /^\/(?:me|users\/[^/]+|groups\/[^/]+|sites\/[^/]+)\/drive\/items\/[^/]+(?:\/content)?$/.test(
          pathPart
        ) ||
        /^\/(?:groups\/[^/]+|sites\/[^/]+)\/drives\/[^/]+\/items\/[^/]+(?:\/content)?$/.test(
          pathPart
        );
      const isDriveItemByPath =
        /^\/drives\/[^/]+\/root:\/.+:(?:\/content)?$/.test(pathPart) ||
        /^\/(?:me|users\/[^/]+|groups\/[^/]+|sites\/[^/]+)\/drive\/root:\/.+:(?:\/content)?$/.test(
          pathPart
        ) ||
        /^\/(?:groups\/[^/]+|sites\/[^/]+)\/drives\/[^/]+\/root:\/.+:(?:\/content)?$/.test(
          pathPart
        );
      if (!isDriveItemById && !isDriveItemByPath) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error:
                  'target must identify a driveItem in OneDrive or SharePoint. Use a drive item metadata path or /content path, such as /drives/{drive-id}/items/{driveItem-id}/content, /me/drive/items/{driveItem-id}, /sites/{site-id}/drive/items/{driveItem-id}, or /me/drive/root:/path/file.ext:/content. Other Graph byte resources must use download-bytes.',
              }),
            },
          ],
          isError: true,
        };
      }
      // The downloadUrl lives on driveItem metadata, not the /content sub-resource.
      // Only strip true Graph content endpoints: ID-addressed /items/{id}/content
      // and path-addressed root:/path/file:/content. A drive item can itself be
      // named "content", so a plain trailing /content is not enough.
      const isDriveContentEndpoint =
        /\/items\/[^/]+\/content$/.test(pathPart) || pathPart.endsWith(':/content');
      const itemPath = isDriveContentEndpoint ? pathPart.slice(0, -'/content'.length) : pathPart;
      try {
        const accountModeError = await checkAccountParamInBearerMode(accountParam, authManager);
        if (accountModeError) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: accountModeError }) }],
            isError: true,
          };
        }

        let accountAccessToken: string | undefined;
        if (authManager && !authManager.isOAuthModeEnabled() && !getRequestTokens()) {
          accountAccessToken = await authManager.getTokenForAccount(accountParam);
        }
        const response = await graphClient.graphRequest(itemPath, {
          accessToken: accountAccessToken,
          // We JSON.parse the metadata below, so force JSON - under --toon it'd be
          // TOON and the parse would fail, masking a real item as "no download url".
          forceJsonOutput: true,
        });
        // graphRequest swallows Graph HTTP errors and returns { isError: true } (see
        // graph-client.ts); surface the real error (401/403/404/429/...) instead of masking
        // it as "no download URL available".
        if (response?.isError) {
          return response;
        }
        const text = response?.content?.[0]?.text;
        let item: Record<string, unknown> | undefined;
        if (typeof text === 'string') {
          try {
            item = JSON.parse(text);
          } catch {
            item = undefined;
          }
        }
        const downloadUrl = item?.['@microsoft.graph.downloadUrl'] as string | undefined;
        const file = item?.file as { mimeType?: string } | undefined;
        // With server-minted URLs on, drive files get this server's short link too: Graph's
        // own URL is ~1,300 characters, too long for an agent that has to type it (#750).
        if (getAttachmentMinting() && item && !item.folder) {
          const name = typeof item.name === 'string' ? item.name : undefined;
          const mimeType = typeof file?.mimeType === 'string' ? file.mimeType : undefined;
          // Name the item by id, not by the path the caller gave: a path-addressed target
          // such as root:/Q1 Report.pdf: is not a plain Graph path, and the id names exactly
          // the item whose metadata was just read.
          const driveId = (item.parentReference as { driveId?: unknown } | undefined)?.driveId;
          const byId =
            typeof driveId === 'string' && typeof item.id === 'string'
              ? `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(item.id)}/content`
              : `${itemPath}/content`;
          const minted = await mintDownloadUrl(byId, accountParam, authManager, undefined, {
            probe: {
              ...(name && { probedName: name }),
              ...(mimeType && { probedContentType: mimeType }),
            },
            fields: { name, size: item.size, contentType: mimeType },
          });
          if (minted) return minted;
        }
        if (getAttachmentMinting() && item?.folder) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error:
                    'target is a folder. get-download-url serves one file; list the folder and ask for each file.',
                }),
              },
            ],
            isError: true,
          };
        }
        if (downloadUrl && needsAuthorization(downloadUrl)) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: `This tenant no longer issues pre-authenticated download URLs, so there is no link that works without an Authorization header. Use download-bytes with target=${itemPath}/content, or for a large file download-bytes-to-file if this server has it.`,
                }),
              },
            ],
            isError: true,
            _meta: response._meta,
          };
        }
        if (!downloadUrl) {
          // The metadata path carries no downloadUrl, but the bytes are still
          // reachable at its /content sub-resource -- which is what a ticket
          // has to name, since that is what the redemption route will GET.
          const minted = await mintDownloadUrl(`${itemPath}/content`, accountParam, authManager);
          if (minted) return minted;
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error:
                    'No pre-authenticated download URL is available for this resource. It may not be a drive item, or it exposes bytes only via download-bytes.',
                }),
              },
            ],
            isError: true,
            _meta: response._meta,
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                downloadUrl,
                name: item?.name,
                size: item?.size,
                contentType: file?.mimeType,
              }),
            },
          ],
          _meta: response._meta,
        };
      } catch (error) {
        const metadata = thrownErrorAuditFields(error);
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: (error as Error).message }) }],
          isError: true,
          ...(Object.keys(metadata).length > 0 ? { _meta: metadata } : {}),
        };
      }
    }),
  },
];

// A plain z.object strips unknown keys, as v1's raw-shape tool() did.
// In strict-params mode, reject unknown keys instead of stripping them.
function registerUtilityToolWithMcp(
  server: McpServer,
  utility: UtilityTool,
  ctx: UtilityToolContext,
  inputSchema = ctx.strictParams
    ? z.object(utility.buildSchema(ctx)).strict()
    : z.object(utility.buildSchema(ctx))
): void {
  server.registerTool(
    utility.name,
    {
      description: utility.description,
      inputSchema: withServedInputSchema(inputSchema, utility.name),
      annotations: {
        title: utility.name,
        readOnlyHint: utility.readOnlyHint ?? true,
        ...(utility.destructiveHint !== undefined
          ? { destructiveHint: utility.destructiveHint }
          : {}),
        openWorldHint: utility.openWorldHint ?? true,
      },
    },
    async (params) => executeUtilityTool(utility, ctx, params)
  );
}

// Every nested `body` field in the generated clients is an itemBody, so an @odata.type
// naming it is the only one that belongs inside a body we just moved fields into
function namesNestedBodyType(value: unknown): boolean {
  return typeof value === 'string' && value.toLowerCase().endsWith('itembody');
}

// Dig out the object shape of a Body schema so flattened top-level params can be
// matched against it (#569). z.lazy (chatMessage etc.) hides it behind def.getter
function bodySchemaShape(schema: z.ZodTypeAny | undefined): Record<string, unknown> | null {
  let current: z.ZodTypeAny | undefined = schema;
  for (let i = 0; i < 10 && current; i++) {
    if (current instanceof z.ZodObject) {
      return current.shape as Record<string, unknown>;
    }
    const def = current.def as {
      innerType?: z.ZodTypeAny;
      in?: z.ZodTypeAny;
      getter?: () => z.ZodTypeAny;
    };
    current = def.innerType ?? def.in ?? def.getter?.();
  }
  return null;
}

// SDK validation hands the handler the PARSED value, and strip-mode objects silently
// drop unknown keys - loose keeps whatever the client sent. Memoized so every HTTP
// request gets the same schema object, and its JSON Schema conversion stays cached.
const lenientBodySchemas = new WeakMap<z.ZodTypeAny, z.ZodTypeAny>();
function lenientBodySchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  let lenient = lenientBodySchemas.get(schema);
  if (!lenient) {
    lenient = buildLenientBodySchema(schema);
    lenientBodySchemas.set(schema, lenient);
  }
  return lenient;
}

function buildLenientBodySchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (schema instanceof z.ZodObject) {
    return schema.loose();
  }
  if (schema instanceof z.ZodOptional) {
    return lenientBodySchema(schema.unwrap() as z.ZodTypeAny).optional();
  }
  if (schema instanceof z.ZodNullable) {
    return lenientBodySchema(schema.unwrap() as z.ZodTypeAny).nullable();
  }
  if (schema instanceof z.ZodLazy) {
    return z.lazy(() => lenientBodySchema(schema.unwrap() as z.ZodTypeAny));
  }
  return schema;
}

// Read-only in Graph - merging an echoed id/timestamp into a POST/PATCH body can 400
const READ_ONLY_BODY_FIELDS = new Set([
  'id',
  'createdDateTime',
  'lastModifiedDateTime',
  'changeKey',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Infers Graph's polymorphic attachment `@odata.type` when an MCP client strips or omits it,
 * preventing `422 Cannot process input of abstract type 'microsoft.graph.attachment'`.
 */
export function applyInferredAttachmentODataType(body: unknown): unknown {
  if (!isPlainObject(body)) return body;
  if (Object.keys(body).some((k) => k.toLowerCase() === '@odata.type')) return body;
  if (typeof body.contentBytes === 'string') {
    return { '@odata.type': '#microsoft.graph.fileAttachment', ...body };
  }
  if (isPlainObject(body.item)) {
    return { '@odata.type': '#microsoft.graph.itemAttachment', ...body };
  }
  if (typeof body.sourceUrl === 'string') {
    return { '@odata.type': '#microsoft.graph.referenceAttachment', ...body };
  }
  return body;
}

/**
 * graph-batch forwards whatever subrequest URLs it is handed, so the user-field allowlist
 * has to be applied to each one rather than to the batch as a whole. Returns the fields
 * kept per subrequest id, which is what the matching subresponses are then projected to.
 */
function restrictBatchSubrequests(
  body: unknown,
  allowlist: string[]
): { body: unknown; restricted: Map<string, string[]> } {
  const restricted = new Map<string, string[]>();
  let changed = false;
  let parsed: unknown = body;
  const wasString = typeof body === 'string';
  if (wasString) {
    try {
      parsed = JSON.parse(body as string);
    } catch {
      return { body, restricted };
    }
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.requests)) return { body, restricted };

  parsed.requests.forEach((request: unknown, index: number) => {
    if (!isPlainObject(request) || typeof request.url !== 'string') return;
    const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET';
    const enforcement = userFieldEnforcement(request.url);
    if (method !== 'GET') return;
    if (enforcement !== 'none') {
      const { url, fields } = restrictUserFieldUrl(request.url, allowlist, enforcement);
      request.url = url;
      restricted.set(String(request.id ?? index), fields);
      changed = true;
      logger.info(`Restricting batch subrequest ${String(request.id ?? index)} to: ${fields}`);
    } else if (shouldStripUserFieldExpand(request.url)) {
      const url = stripUserFieldExpandFromUrl(request.url);
      if (url !== request.url) {
        request.url = url;
        changed = true;
        logger.info(`Removing $expand from batch subrequest ${String(request.id ?? index)}`);
      }
    }
  });

  if (!changed) return { body, restricted };
  return { body: wasString ? JSON.stringify(parsed) : parsed, restricted };
}

function projectBatchSubresponses(data: unknown, restricted: Map<string, string[]>): unknown {
  if (!isPlainObject(data) || !Array.isArray(data.responses)) return data;
  return {
    ...data,
    responses: data.responses.map((subresponse: unknown) => {
      if (!isPlainObject(subresponse)) return subresponse;
      const fields = restricted.get(String(subresponse.id));
      if (!fields) return subresponse;
      return { ...subresponse, body: projectSelectedFields(subresponse.body, fields, true) };
    }),
  };
}

/**
 * The byte-passthrough tools return whatever Graph sent, verbatim, so there is no
 * projection step to enforce the allowlist in. A profile read through one of them has to
 * be refused instead.
 */
function userProfilePassthroughError(
  target: string,
  userFields: string[] | undefined
): CallToolResult | undefined {
  if (userFields === undefined || !targetsUserProfile(target)) return undefined;
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: 'user_fields_restricted',
          message:
            'This deployment restricts which user profile fields may be returned, and this tool returns the response bytes verbatim. Use list-users, which applies the restriction.',
        }),
      },
    ],
    isError: true,
  };
}

// Object.hasOwn, but tsconfig targets ES2020. Not `in` - that would match
// toString/constructor through the prototype
function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// JSON.stringify recurses, so a params object nested deeply enough overflows the stack -
// on Node 20 well before Node 26. It runs before the try below, so an unguarded throw
// escapes executeGraphTool entirely: the caller gets a protocol error instead of a tool
// error, and no audit record is written at all. Nesting depth is caller-controlled.
function describeParamsForLog(params: Record<string, unknown>): string {
  // Shape only: parameter values carry the user's search text, filters and message bodies.
  return describeShape(params);
}

// A quote inside an OData string literal is doubled, e.g. TimeZoneStandard='{TimeZoneStandard}'
function escapeIfStringLiteral(template: string, names: string[], value: unknown): string {
  const quoted = names.some((n) => template.includes(`'{${n}}'`) || template.includes(`':${n}'`));
  return quoted ? String(value).replace(/'/g, "''") : String(value);
}

// A skipEncoding value goes in raw, so it must not bring path segments of its own. The one
// that is a whole trailing segment (/sites/{site-id}:/{path}) is a path already, and there
// it is the ":" ending path addressing that would start a new one.
function rawValueAddsSegments(template: string, names: string[], value: string): boolean {
  const isTail = names.some((n) => template.endsWith(`/{${n}}`) || template.endsWith(`/:${n}`));
  return isTail ? value.includes(':') : value.includes('/');
}

// A :name placeholder ends where the name does, so :chatMessageId is not the start of
// :chatMessageId1
function colonPlaceholder(name: string): RegExp {
  return new RegExp(`:${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`);
}

// Fills the placeholder of one path param, written {message-id} (endpoints.json) or
// :messageId (generated client). A function replacement, so "$`" and "$'" in a raw
// value are not replacement patterns.
function fillPathParam(path: string, names: string[], value: string): string {
  for (const name of new Set(names)) {
    path = path.replace(`{${name}}`, () => value).replace(colonPlaceholder(name), () => value);
  }
  return path;
}

// Same boundary as fillPathParam, so a name that only starts a placeholder (`message`
// on a :messageId path) goes on to the body rescue or the drop warning
function hasPathPlaceholder(path: string, names: string[]): boolean {
  return names.some((name) => path.includes(`{${name}}`) || colonPlaceholder(name).test(path));
}

function invalidPathParameter(message: string) {
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify({ error: 'invalid_path_parameter', message }) },
    ],
    isError: true,
  };
}

// The download tools take a Graph path as given, and the checks on it read that string
function unalteredTargetError(target: string) {
  if (isUnalteredGraphPath(target.split('?')[0])) return undefined;
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          error: 'target must not contain "." or ".." segments, a fragment or a backslash.',
        }),
      },
    ],
    isError: true,
  };
}

// The on/off controls the parameter loop below skips, for the tools registration gives
// them to. Registration types them as booleans, but execute-tool hands its parameters over
// unchecked, and a string "true" reads as off: fetchAllPages would return one page as if
// it were the whole list (#893). One the tool lacks is left to the loop, as before.
function nonBooleanControlError(
  tool: (typeof api.endpoints)[0],
  config: EndpointConfig | undefined,
  params: Record<string, unknown>
) {
  const controls = [
    'includeHeaders',
    'excludeResponse',
    ...(isFetchAllPagesApplicable(tool) ? ['fetchAllPages'] : []),
    ...(isDestructiveOperation(tool.method, config) ? ['confirm'] : []),
    ...(config?.supportsExpandExtendedProperties ? ['expandExtendedProperties'] : []),
  ];
  // Empty means unset, as for the rest of the parameters
  const name = controls.find(
    (key) => params[key] != null && params[key] !== '' && typeof params[key] !== 'boolean'
  );
  if (!name) return undefined;
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          error: 'invalid_query_parameter',
          parameter: name,
          message: 'Must be true or false (a boolean).',
        }),
      },
    ],
    isError: true,
  };
}

async function executeGraphTool(
  tool: (typeof api.endpoints)[0],
  config: EndpointConfig | undefined,
  graphClient: GraphClient,
  params: Record<string, unknown>,
  authManager?: AuthManager,
  userFields?: string[],
  strictParams = false,
  availableTools?: GraphToolRegistry
): Promise<CallToolResult> {
  logger.info(`Tool ${tool.alias} called with params: ${describeParamsForLog(params)}`);

  const nonBoolean = nonBooleanControlError(tool, config, params);
  if (nonBoolean) return nonBoolean;

  if (
    isConfirmGateEnabled() &&
    isDestructiveOperation(tool.method, config) &&
    params.confirm !== true
  ) {
    logger.warn(
      `Refusing destructive tool ${tool.alias} (${tool.method.toUpperCase()}): missing confirm: true`
    );
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'confirmation_required',
            tool: tool.alias,
            method: tool.method.toUpperCase(),
            destructive: true,
            message:
              'This tool modifies user data. Re-call with parameter "confirm": true after the user has explicitly approved the operation.',
          }),
        },
      ],
      isError: true,
    };
  }

  const requestId = randomUUID();
  const startTime = Date.now();
  const upn = getUserIdentityForAudit(getRequestTokens()?.accessToken);
  const httpMethod = tool.method.toUpperCase();
  let targetResource: AuditTargetResource | undefined;
  // Hoisted alongside targetResource so the catch-path audit can still report
  // recipients. A send that times out or trips the breaker is exactly the
  // ambiguous case: a thrown request is not proof that nothing was delivered.
  let body: unknown = null;

  try {
    const accountParam = params.account as string | undefined;

    // In OAuth/HTTP bearer mode, refuse an `account` param that doesn't match the bearer
    // identity instead of silently returning the bearer user's data (discussion #467).
    const accountModeError = await checkAccountParamInBearerMode(accountParam, authManager);
    if (accountModeError) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: accountModeError }) }],
        isError: true,
      };
    }

    // Resolve account-specific token if `account` parameter is provided (or auto-resolve for single account).
    // Skip in OAuth/HTTP mode — let the request context drive token selection via GraphClient.
    // Also skip when a request-context token exists (HTTP/OAuth flow where token comes from middleware).
    let accountAccessToken: string | undefined;
    if (authManager && !authManager.isOAuthModeEnabled() && !getRequestTokens()) {
      try {
        // Every alternative the tool has, work ones included: the auth manager keeps only
        // those the server requests, then refuses an account whose own scopes
        // (--account-allowed-scopes) fit none of them.
        accountAccessToken = await authManager.getTokenForAccount(
          accountParam,
          getEndpointScopeGroups(config, 'org')
        );
      } catch (err) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: (err as Error).message }),
            },
          ],
          isError: true,
        };
      }
    }

    // skiptoken only where registration offers it, so a tool that does not page refuses it
    const generatedParameters = tool.parameters || [];
    const parameterDefinitions = isSkiptokenApplicable(
      tool,
      generatedParameters.map((p) => p.name),
      config
    )
      ? withSkiptoken(generatedParameters)
      : generatedParameters;

    let path = tool.path;
    const queryParams: Record<string, string> = {};
    const headers: Record<string, string> = {};

    // Body fields the client passed as top-level params (#569) - merged into the
    // request body after the loop
    const bodyShape = bodySchemaShape(
      parameterDefinitions.find((p) => p.type === 'Body')?.schema as z.ZodTypeAny | undefined
    );
    const strayBodyFields: Record<string, unknown> = {};
    const unrecognizedParams: string[] = [];
    // execute-tool does not check its parameters, so a path parameter can be missing (#906)
    const missingPathParams = new Set(
      parameterDefinitions.filter((p) => p.type === 'Path').map((p) => p.name)
    );
    // Set when the caller's body was reshaped because it held a nested field (an itemBody)
    // rather than the entity itself - then the caller never wrote the entity, so flattened
    // siblings are still its intended fields even on PATCH (#731)
    let bodyRepaired = false;
    const memberNameFilter =
      config?.nameFilter && typeof params.name === 'string' ? params.name : undefined;

    for (const [paramName, paramValue] of Object.entries(params)) {
      if (paramName === 'fileName' && config?.blobOutput) continue;
      if (paramName === 'name' && config?.nameFilter) continue;
      if (paramName === 'token' && config?.deltaToken) continue;
      if (
        config?.bodyParams &&
        Object.prototype.hasOwnProperty.call(config.bodyParams, paramName)
      ) {
        continue;
      }
      // Skip control parameters - not part of the Microsoft Graph API
      if (
        ['account', 'confirm', 'fetchAllPages', 'includeHeaders', 'excludeResponse'].includes(
          paramName
        ) ||
        (paramName === 'timezone' && (!strictParams || config?.supportsTimezone)) ||
        (paramName === 'expandExtendedProperties' &&
          (!strictParams || config?.supportsExpandExtendedProperties))
      ) {
        continue;
      }

      // Convert kebab-case param names to camelCase for path param matching.
      // endpoints.json uses {message-id} but hack.ts extracts :messageId (camelCase) from the path.
      // LLMs may pass "message-id" (kebab) — we normalize so both forms work.
      const camelCaseParamName = paramName.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

      // The tool's name (top), the spec's ($top), or camelCase for kebab-case path params.
      // Query names also match in any case
      const paramDef =
        parameterDefinitions.find(
          (p) => p.name === paramName || p.wireName === paramName || p.name === camelCaseParamName
        ) ?? findQueryParameter(parameterDefinitions, paramName);

      // execute-tool and passthrough inputs must follow the same contract as
      // discovery and normal registration. An OData option this tool lacks is refused, not
      // sent, unless it is a flattened body field (#569). Empty means unset, as for the rest
      const hasValue = paramValue != null && paramValue !== '';
      const bodyField =
        bodyShape && (hasOwn(bodyShape, paramName) || hasOwn(bodyShape, camelCaseParamName));
      const missingOption =
        paramDef || bodyField ? undefined : missingQueryOption(SPEC_QUERY_OPTIONS, paramName);
      // Strict mode reports an empty one with the other unknown params instead
      if (missingOption && !hasValue && !strictParams) continue;
      const queryDef = paramDef ?? missingOption;
      if (queryDef?.type === 'Query' && hasValue) {
        const schema =
          queryDef === paramDef
            ? queryParameterSchema(queryDef.name, queryDef.schema ?? z.any(), config)
            : undefined;
        if (!schema || !schema.safeParse(paramValue).success) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: 'invalid_query_parameter',
                  parameter: queryDef.wireName,
                  message: schema
                    ? 'Value does not match the query contract. Check get-tool-schema.'
                    : 'This endpoint does not support this query parameter.',
                  ...(!schema && config?.queryParams
                    ? {
                        supported: [
                          ...config.queryParams.map(
                            (name) =>
                              findQueryParameter(parameterDefinitions, name)?.wireName ?? name
                          ),
                          ...(config.deltaToken ? ['token'] : []),
                        ],
                      }
                    : {}),
                }),
              },
            ],
            isError: true,
          };
        }
      }

      if (paramDef) {
        switch (paramDef.type) {
          case 'Path': {
            // Check if this parameter should skip URL encoding (for function-style API calls)
            const shouldSkipEncoding = config?.skipEncoding?.includes(paramName) ?? false;
            // Use encodeURIComponent but preserve '=' which is valid in path segments (RFC 3986)
            // and commonly appears in Microsoft Graph base64-encoded resource IDs.
            // Without this, IDs like "AAMk...AAA=" become "AAMk...AAA%3D" causing 404 errors.
            // First we encode, then unencode. Crazy, check out https://github.com/Softeria/ms-365-mcp-server/issues/245
            const names = [paramName, camelCaseParamName];
            if (shouldSkipEncoding && rawValueAddsSegments(tool.path, names, `${paramValue}`)) {
              return invalidPathParameter(
                `'${paramName}' cannot add path segments to this endpoint: no "/" in a value, and no ":" in a site path.`
              );
            }
            const encodedValue = shouldSkipEncoding
              ? (paramValue as string)
              : encodeURIComponent(escapeIfStringLiteral(tool.path, names, paramValue)).replace(
                  /%3D/g,
                  '='
                );

            // Replace both the original param name and the camelCase variant
            // to handle {message-id} (endpoints.json) and :messageId (generated client) formats
            // A function, so "$`" and "$'" in a raw value are not replacement patterns
            path = fillPathParam(path, names, encodedValue);
            missingPathParams.delete(paramDef.name);
            break;
          }

          case 'Query':
            if (paramValue !== '' && paramValue != null) {
              queryParams[paramDef.wireName] = `${paramValue}`;
            }
            break;

          case 'Body':
            if (paramDef.schema) {
              const parseResult = paramDef.schema.safeParse(paramValue);
              if (!parseResult.success) {
                const wrapped = { [paramName]: paramValue };
                const wrappedResult = paramDef.schema.safeParse(wrapped);
                if (wrappedResult.success) {
                  logger.info(
                    `Auto-corrected parameter '${paramName}': AI passed nested field directly, wrapped it as {${paramName}: ...}`
                  );
                  body = wrapped;
                  bodyRepaired = true;
                } else {
                  body = paramValue;
                }
              } else {
                body = paramValue;
              }
            } else {
              body = paramValue;
            }
            break;

          case 'Header':
            headers[paramDef.wireName] = `${paramValue}`;
            break;
        }
      } else if (
        paramName === 'body' &&
        (!strictParams || (httpMethod !== 'GET' && !config?.fixedBody))
      ) {
        body = paramValue;
        logger.info(`Set body param: ${describeShape(body)} (${serializedSize(body)} bytes)`);
      } else if (hasPathPlaceholder(path, [paramName, camelCaseParamName])) {
        // Fallback: path param not declared in tool.parameters (generated client omits them).
        // Replace placeholder directly so the URL is valid.
        const encodedValue = encodeURIComponent(
          escapeIfStringLiteral(tool.path, [paramName, camelCaseParamName], paramValue)
        ).replace(/%3D/g, '=');
        path = fillPathParam(path, [paramName, camelCaseParamName], encodedValue);
        logger.info(`Path param fallback: replaced :${camelCaseParamName} with encoded value`);
      } else if (paramName.toLowerCase() === 'accept' && config?.acceptType) {
        // The synthetic Accept param added for acceptType endpoints. It has no entry in
        // the generated client's parameter list, so it lands here rather than in the
        // 'Header' case above. Same rule as the byte-download tools; an empty value
        // means unset, so the configured default still applies.
        if (paramValue !== '' && paramValue != null) {
          if (typeof paramValue !== 'string' || !isAcceptValue(paramValue)) {
            throw new Error(ACCEPT_VALUE_ERROR);
          }
          headers['Accept'] = paramValue;
        }
      } else if (paramName.toLowerCase() === 'if-match' && config?.supportsIfMatch) {
        // Some generated operations omit this Graph-supported header. Expose it only on
        // configured endpoints and forward it through the same request header path.
        // An empty value means unset, as for Accept above.
        if (paramValue !== '' && paramValue != null) {
          headers['If-Match'] = `${paramValue}`;
        }
      } else if (
        bodyShape &&
        (hasOwn(bodyShape, paramName) || hasOwn(bodyShape, camelCaseParamName)) &&
        !READ_ONLY_BODY_FIELDS.has(hasOwn(bodyShape, paramName) ? paramName : camelCaseParamName)
      ) {
        // Client flattened the body object into top-level params - rescue instead of
        // dropping. The read-only check uses the resolved name so kebab-case variants
        // can't sneak past
        const fieldName = hasOwn(bodyShape, paramName) ? paramName : camelCaseParamName;
        strayBodyFields[fieldName] = paramValue;
        logger.info(
          `Body field fallback: merging top-level param '${fieldName}' into request body`
        );
      } else if (strictParams) {
        unrecognizedParams.push(paramName);
      } else {
        logger.warn(
          `Dropping unrecognized parameter ${describeText(paramName)} for tool ${tool.alias}`
        );
      }
    }

    if (strictParams && unrecognizedParams.length > 0) {
      const suggestedTool = findUserScopedTwinTool(
        tool,
        config,
        unrecognizedParams,
        availableTools
      );
      return unknownParametersError(tool.alias, unrecognizedParams, suggestedTool);
    }

    if (missingPathParams.size > 0) {
      const quoted = [...missingPathParams].map((name) => `'${name}'`).join(', ');
      return invalidPathParameter(
        `Missing path parameter(s) ${quoted}. Check the tool schema for accepted parameters.`
      );
    }

    // encodeURIComponent leaves "." alone and skipEncoding values go in raw, so a path
    // parameter can still be a dot segment or carry its own "?" or "#" (GHSA-42wc-j69p-jppq)
    if (!isUnalteredGraphPath(path)) {
      return invalidPathParameter(
        'A path parameter would send this request to a different endpoint. Path parameters cannot be "." or "..", or contain "/../", "?", "#" or a backslash. Percent-encode "?" and "#" that are part of a name.'
      );
    }

    // The client passed the nested itemBody's own fields as the whole request body - move
    // them under the schema's `body` field (#620). Graph body schemas are all-optional, so
    // the safeParse wrap in `case 'Body'` can't catch this: the inner itemBody parses clean
    // as the outer type. A key only moves if it belongs to the nested field's own shape;
    // being unknown to the outer shape means nothing, because generated schemas are trimmed
    // subsets that passthrough real fields (message.isRead isn't in the shape). Keys are
    // matched case-insensitively, and anything left behind stays top-level so a stray
    // sibling can't cost us the repair - or get buried in the body and silently lost
    if (
      isPlainObject(body) &&
      bodyShape != null &&
      hasOwn(bodyShape, 'body') &&
      !Object.keys(body).some((k) => k.toLowerCase() === 'body')
    ) {
      const nestedShape = bodySchemaShape(bodyShape.body as z.ZodTypeAny);
      if (nestedShape != null) {
        const nestedKeys = new Set(Object.keys(nestedShape).map((k) => k.toLowerCase()));
        const outerKeys = new Set(Object.keys(bodyShape).map((k) => k.toLowerCase()));
        // Null-prototype accumulators: a literal would route a '__proto__' key through the
        // legacy setter, dropping the field instead of storing it
        const nested: Record<string, unknown> = Object.create(null);
        const kept: Record<string, unknown> = Object.create(null);
        const annotations: Record<string, unknown> = Object.create(null);

        for (const [key, value] of Object.entries(body)) {
          const lower = key.toLowerCase();
          if (key.startsWith('@')) {
            // An annotation belongs to whatever it names, so only an @odata.type naming the
            // nested type travels with the moved fields. An outer @odata.type (or an
            // @odata.etag) describes the entity it is already on and stays put
            if (lower === '@odata.type' && namesNestedBodyType(value)) {
              annotations[key] = value;
            } else {
              kept[key] = value;
            }
          } else if (nestedKeys.has(lower) && !outerKeys.has(lower)) {
            nested[key] = value;
          } else {
            kept[key] = value;
          }
        }

        if (Object.keys(nested).length > 0) {
          body = { ...kept, body: { ...nested, ...annotations } };
          bodyRepaired = true;
          logger.info(
            `Moved misplaced fields into nested 'body' for ${tool.alias}: ${Object.keys(nested).join(', ')}`
          );
        }
      }
    }

    if (Object.keys(strayBodyFields).length > 0) {
      if (
        httpMethod === 'PATCH' &&
        !bodyRepaired &&
        isPlainObject(body) &&
        Object.keys(body).length > 0
      ) {
        // A PATCH changes exactly the properties it carries, so an explicit entity body is
        // authoritative: merging flattened siblings would update properties the caller never
        // put in it (#731). Field names only - the values can be message content
        logger.warn(
          `Ignoring flattened body fields (${Object.keys(strayBodyFields).join(', ')}) for ${tool.alias}: PATCH uses the explicit body as-is; put every property to change inside body`
        );
      } else if (isPlainObject(body)) {
        // Spread order lets an explicit body win over stray duplicates
        body = { ...strayBodyFields, ...body };
        logger.info(`Merged flattened body fields: ${Object.keys(strayBodyFields).join(', ')}`);
      } else if (body == null) {
        body = strayBodyFields;
        logger.info(`Merged flattened body fields: ${Object.keys(strayBodyFields).join(', ')}`);
      } else {
        logger.warn(
          `Cannot merge flattened body fields (${Object.keys(strayBodyFields).join(', ')}) into non-object request body; dropping them`
        );
      }
    }

    if (config?.mentionShorthand) {
      const rewritten = rewriteMentionShorthand(body);
      if (rewritten.error) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: rewritten.error }) }],
          isError: true,
        };
      }
      body = rewritten.body;
    }

    if (config?.inferAttachmentODataType) {
      body = applyInferredAttachmentODataType(body);
    }

    const skiptokenError = normalizeSkiptokenQueryParam(
      queryParams,
      tool.alias,
      config?.deltaToken
    );
    if (skiptokenError) return skiptokenError;
    if (config?.deltaToken) {
      const deltaTokenError = normalizeDeltaTokenParam(
        params.token,
        queryParams,
        tool.alias,
        config.deltaToken
      );
      if (deltaTokenError) return deltaTokenError;
    }

    if (config?.plainSearch && queryParams['$search'] !== undefined) {
      const search = queryParams['$search'].trim();
      delete queryParams['$search'];
      // A quoted * matches nothing, and the param description asks models to quote
      queryParams['search'] = /^"\s*\*\s*"$/.test(search) ? '*' : search;
    }

    clampTopQueryParam(queryParams);
    const searchError = normalizeSearchQueryParam(queryParams, tool.path, tool.alias);
    if (searchError) return searchError;
    guardCalendarViewSubjectFilter(queryParams, tool);

    const preferValues: string[] = [];

    // Handle timezone parameter for calendar endpoints. Blank or non-string (discovery
    // passes raw values) counts as not given, so the server default applies.
    const callTimezone = typeof params.timezone === 'string' ? params.timezone.trim() : '';
    const timezone = config?.supportsTimezone ? callTimezone || getDefaultTimezone() : undefined;
    if (timezone) {
      preferValues.push(`outlook.timezone="${timezone}"`);
      logger.info(`Setting timezone preference: outlook.timezone="${timezone}"`);
    }

    const bodyFormat = process.env.MS365_MCP_BODY_FORMAT || 'text';
    if (bodyFormat !== 'html' && tool.method.toUpperCase() === 'GET') {
      preferValues.push(`outlook.body-content-type="${bodyFormat}"`);
    }

    // Trimmed, as an empty orderby array arrives here as ''
    if (
      config?.honorNonIndexedQueries &&
      (queryParams['$filter']?.trim() || queryParams['$orderby']?.trim())
    ) {
      preferValues.push('HonorNonIndexedQueriesWarningMayFailRandomly');
    }

    // On these tools $top ends the whole sync: Graph hands out a deltaLink and never sends the
    // rest. Learn documents odata.maxpagesize as their page size (#907)
    if (config?.deltaToken === '$deltatoken' && queryParams['$top'] !== undefined) {
      preferValues.push(`odata.maxpagesize=${queryParams['$top']}`);
      delete queryParams['$top'];
    }

    if (preferValues.length > 0) {
      headers['Prefer'] = preferValues.join(', ');
    }

    // Handle expandExtendedProperties parameter for calendar endpoints
    if (config?.supportsExpandExtendedProperties && params.expandExtendedProperties === true) {
      const expandValue = 'singleValueExtendedProperties';
      if (queryParams['$expand']) {
        queryParams['$expand'] += `,${expandValue}`;
      } else {
        queryParams['$expand'] = expandValue;
      }
      logger.info(`Adding $expand=${expandValue} for extended properties`);
    }

    if (config?.contentType) {
      headers['Content-Type'] = config.contentType;
      logger.info(`Setting custom Content-Type: ${config.contentType}`);
    }

    if (config?.acceptType && !headers['Accept']) {
      headers['Accept'] = config.acceptType;
      logger.info(`Setting custom Accept: ${config.acceptType}`);
    }
    // The fallback applies whenever the configured default is what goes out, even
    // when the caller echoed it explicitly; a different explicit Accept is honoured as-is.
    const acceptFallback =
      // Media types compare case-insensitively (RFC 9110 §8.3.1).
      config?.acceptType && headers['Accept']?.toLowerCase() === config.acceptType.toLowerCase()
        ? config.acceptFallback
        : undefined;

    // Captured before the query string is built so the same value can be reapplied to
    // the response for the operations where Graph ignores it (#660). $select is what
    // triggers projection; $expand only widens what survives it, since in OData an
    // expanded navigation property comes back in addition to the selected fields
    // (supportsExpandExtendedProperties adds one of its own just above).
    // A select of only blanks and commas ([], ' ', ',') counts as none: Graph answers
    // $select= with a 400, and a defaultSelect would otherwise be skipped. Anything else,
    // even one parseSelectFields can't read like '/subject', goes to Graph to judge.
    if (queryParams['$select'] !== undefined && !queryParams['$select'].replace(/[\s,]/g, '')) {
      delete queryParams['$select'];
    }
    // A defaultSelect only trims the response here and is never sent: Learn lists no
    // $select on these actions, so the request stays what it was before #877.
    const usesDefaultSelect = Boolean(config?.defaultSelect) && !queryParams['$select'];
    const requestedSelect = parseSelectFields(
      usesDefaultSelect ? config?.defaultSelect : queryParams['$select']
    );
    const draftAttachmentProjection =
      config?.supportsDraftAttachmentInventory &&
      queryParams['$select'] === DRAFT_ATTACHMENT_FIELDS &&
      queryParams['$expand'] === undefined;
    // Keyed on the Graph path, not the tool name: every tool that reaches the users
    // surface has to be covered, not just list-users.
    const enforcement = userFields === undefined ? 'none' : userFieldEnforcement(path);
    const isUserFieldBoundary = enforcement !== 'none';
    const boundaryFields =
      isUserFieldBoundary && userFields !== undefined
        ? restrictUserFieldQuery(queryParams, userFields, enforcement)
        : [];
    if (userFields !== undefined && shouldStripUserFieldExpand(path)) {
      delete queryParams['$expand'];
    }
    if (isUserFieldBoundary) {
      logger.info(
        `Restricting ${tool.alias} to configured user fields (${enforcement}): ${boundaryFields}`
      );
    }
    // graph-batch carries its subrequests in the body, so the restriction has to be
    // applied per subrequest URL and then to each matching subresponse.
    let batchRestricted = new Map<string, string[]>();
    if (userFields !== undefined) {
      const restrictedBatch = restrictBatchSubrequests(body, userFields);
      body = restrictedBatch.body;
      batchRestricted = restrictedBatch.restricted;
    }
    const projectionSelect = isUserFieldBoundary ? boundaryFields : requestedSelect;
    const keepFields = [
      ...new Set([...projectionSelect, ...parseSelectFields(queryParams['$expand'])]),
    ];

    if (Object.keys(queryParams).length > 0) {
      const queryString = Object.entries(queryParams)
        .map(([key, value]) => `${key}=${encodeURIComponent(value).replace(/%2C/gi, ',')}`)
        .join('&');
      path = `${path}${path.includes('?') ? '&' : '?'}${queryString}`;
    }

    const options: {
      method: string;
      headers: Record<string, string>;
      body?: string | Buffer | Uint8Array;
      rawResponse?: boolean;
      includeHeaders?: boolean;
      excludeResponse?: boolean;
      queryParams?: Record<string, string>;
      accessToken?: string;
      apiVersion?: string;
      forceJsonOutput?: boolean;
      forceBinary?: boolean;
      maxBytes?: number;
      blobOutput?: { fileName?: string };
      acceptFallback?: AcceptFallback;
    } = {
      method: tool.method.toUpperCase(),
      headers,
      ...(acceptFallback ? { acceptFallback } : {}),
    };

    // A fixedBody tool has no body param of its own, so this is the whole body
    if (config?.fixedBody) {
      const built = buildFixedBody(config.fixedBody, config.bodyParams ?? {}, params);
      if ('error' in built) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: built.error }) }],
          isError: true,
        };
      }
      body = built.body;
    }

    if (config?.blobOutput && isBlobOutputEnabled()) {
      options.forceBinary = true;
      options.maxBytes = getBlobMaxBytes();
      options.blobOutput = {
        fileName: typeof params.fileName === 'string' ? params.fileName : undefined,
      };
    }

    // Route beta-flagged endpoints to the /beta surface; everything else stays on v1.0.
    if (config?.apiVersion) {
      options.apiVersion = config.apiVersion;
    }

    if (options.method !== 'GET' && body) {
      if (tool.requestFormat === 'binary' && typeof body === 'string') {
        options.body = Buffer.from(body, 'base64');
        if (!config?.contentType) {
          headers['Content-Type'] = 'application/octet-stream';
        }
      } else if (config?.contentType === 'text/html') {
        if (typeof body === 'string') {
          options.body = body;
        } else if (typeof body === 'object' && 'content' in body) {
          options.body = (body as { content: string }).content;
        } else {
          options.body = String(body);
        }
      } else {
        options.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
    }

    const isProbablyMediaContent =
      tool.errors?.some((error) => error.description === 'Retrieved media content') ||
      // path already carries the query string, e.g. ?includeIDs=true on OneNote page content
      path.split('?')[0].endsWith('/content');

    if (config?.returnDownloadUrl && path.endsWith('/content')) {
      path = path.replace(/\/content$/, '');
      logger.info(
        `Auto-returning download URL for ${tool.alias} (returnDownloadUrl=true in endpoints.json)`
      );
    } else if (isProbablyMediaContent) {
      options.rawResponse = true;
    }

    // Set includeHeaders if requested
    if (params.includeHeaders === true) {
      options.includeHeaders = true;
    }

    // Set excludeResponse if requested
    if (params.excludeResponse === true) {
      options.excludeResponse = true;
    }

    // Pass account-resolved token if available
    if (accountAccessToken) {
      options.accessToken = accountAccessToken;
    }

    targetResource = deriveTargetResource({
      pathPattern: config?.pathPattern ?? tool.path,
      params,
    });

    // Path without its query string (where $search and $filter text lives); options by
    // shape only. The per-request token is left out and marked.
    const { accessToken: _redacted, ...safeOptions } = options;
    logger.info(
      `Making graph request to ${describeUrl(path)} [${options.method || 'GET'}] with options: ${describeShape(safeOptions)}${_redacted ? ' [accessToken=REDACTED]' : ''}`
    );

    const fetchAllPages = params.fetchAllPages === true;
    const paginationEnabled = paginationAllowed();
    if (fetchAllPages && !paginationEnabled) {
      logger.info(
        'fetchAllPages requested but MS365_MCP_ALLOW_PAGINATION is disabled; returning first page only'
      );
    }
    // Force every page to JSON so the merge loop can parse them. Under --toon they'd
    // be TOON and JSON.parse would throw, silently returning only page one (#560).
    // The merged result gets re-encoded once at the end.
    const mergePages = fetchAllPages && paginationEnabled;
    // Projecting means parsing the body, and under --toon JSON.parse would throw and
    // leave the response untrimmed. Same reason the merge below forces JSON (#560).
    const willProject =
      (requestedSelect.length > 0 || isUserFieldBoundary) && params.excludeResponse !== true;
    const willProjectBatch = batchRestricted.size > 0 && params.excludeResponse !== true;
    const willFilterMembers =
      memberNameFilter !== undefined &&
      memberNameFilter.trim() !== '' &&
      params.excludeResponse !== true;
    if (mergePages || willProject || willProjectBatch || willFilterMembers) {
      options.forceJsonOutput = true;
    }

    let response = await graphClient.graphRequest(path, options);

    const shouldProject = willProject && !response?.isError;
    let projectionHandled = false;
    // Filter before serialize(), like projection: under --toon serialize() emits TOON and
    // JSON.parse on it would throw, silently skipping the filter (#560).
    let memberFilterHandled = false;
    const applyMemberFilter = (body: unknown): unknown => {
      if (!willFilterMembers) return body;
      memberFilterHandled = true;
      const filtered = filterMembersByName(body, memberNameFilter as string);
      if (isPlainObject(filtered) && Array.isArray(filtered.value) && response._meta) {
        response._meta = { ...response._meta, result_count: filtered.value.length };
      }
      return filtered;
    };
    const applyProjection = (body: unknown): unknown => {
      // The draft inventory never needs file contents, even if Graph ignores $select
      // or returns an item with none of the requested metadata.
      if (draftAttachmentProjection) {
        if (!isPlainObject(body) || !Array.isArray(body.value)) return {};
        const envelope = ['@odata.nextLink', '@odata.count', 'incomplete', 'truncated'];
        const fields = [...requestedSelect, '@odata.type'];
        return {
          ...Object.fromEntries(
            envelope.filter((key) => Object.hasOwn(body, key)).map((key) => [key, body[key]])
          ),
          value: body.value.map((item) =>
            isPlainObject(item)
              ? Object.fromEntries(
                  fields
                    .filter(
                      (key) =>
                        Object.hasOwn(item, key) &&
                        (item[key] === null ||
                          ['string', 'number', 'boolean'].includes(typeof item[key]))
                    )
                    .map((key) => [key, item[key]])
                )
              : null
          ),
        };
      }
      // Binary, raw-text and ack payloads are wrapped in an envelope of this server's
      // own making. Projecting one strips every key and hands back {}, losing the
      // transcript or file outright.
      if (isTransportEnvelope(body)) {
        logger.info('Skipping $select projection: body is a transport envelope, not a resource');
        return body;
      }
      // Graph never rejects a misspelled property on the endpoints that ignore $select,
      // so without this a typo would silently empty the response instead of erroring.
      // The user-field boundary is exempt: there, returning the body untrimmed would hand
      // back every property Graph sent, which is the one outcome the allowlist forbids.
      if (!isUserFieldBoundary && !anyFieldPresent(body, projectionSelect)) {
        logger.warn(
          `None of the requested $select fields (${projectionSelect.join(',')}) appear in the response; returning it untrimmed`
        );
        return body;
      }
      return projectSelectedFields(body, keepFields, isUserFieldBoundary);
    };

    function invalidDraftAttachmentPage(body: Record<string, unknown>): boolean {
      const cursor = body['@odata.nextLink'];
      return Boolean(
        body.truncated ||
        body.incomplete ||
        (Object.hasOwn(body, '@odata.nextLink') && (typeof cursor !== 'string' || !cursor))
      );
    }

    if (mergePages && response?.content?.[0]?.text) {
      type ODataPage = {
        value?: unknown[];
        '@odata.nextLink'?: string;
        '@odata.deltaLink'?: string;
        '@odata.count'?: number;
        [key: string]: unknown;
      };
      let combinedResponse: ODataPage | undefined;
      try {
        combinedResponse = JSON.parse(response.content[0].text) as ODataPage;

        // Only merge if page one is actually a collection. fetchAllPages can be set
        // on a single-object GET too, and we'd otherwise graft a bogus value:[] on it.
        const firstValue = combinedResponse.value;
        if (Array.isArray(firstValue)) {
          let allItems: unknown[] = firstValue;
          let nextLink = combinedResponse['@odata.nextLink'];
          if (draftAttachmentProjection && invalidDraftAttachmentPage(combinedResponse)) {
            combinedResponse.incomplete = true;
          }
          let pageCount = 1;
          // Page one's bytes, to be added to as pages arrive. Undefined stays
          // undefined rather than becoming 0: an unknown total must not read as
          // an empty one.
          let totalResponseBytes = response._meta?.response_bytes;
          const maxPages = positiveIntFromEnv('MS365_MCP_MAX_PAGES', DEFAULT_MAX_PAGES);
          const maxItems = positiveIntFromEnv('MS365_MCP_MAX_ITEMS', DEFAULT_MAX_ITEMS);
          // Graph only emits @odata.deltaLink on the final page of a /delta query.
          // Track it across the pagination loop so we can stamp it on the combined
          // response — otherwise fetchAllPages on a /delta endpoint silently drops
          // the resume token and forces callers to re-list from scratch.
          let deltaLink = combinedResponse['@odata.deltaLink'];

          while (nextLink && pageCount < maxPages && allItems.length < maxItems) {
            logger.info(`Fetching page ${pageCount + 1} from: ${describeUrl(nextLink)}`);

            // Extract path + query string from the nextLink URL.
            // Pass the full path (with query string) as the endpoint so that
            // $skiptoken and other pagination params are preserved.
            // Previously, query params were extracted into nextOptions.queryParams
            // but graphRequest/performRequest never read that field — they were lost.
            const url = new URL(nextLink);
            // nextLink is absolute and version-qualified (/v1.0/... or /beta/...). Strip the
            // version segment so performRequest can re-apply the request's own apiVersion.
            const nextEndpoint = url.pathname.replace(/^\/(v1\.0|beta)/, '');
            if (draftAttachmentProjection) {
              // Stay on this draft's list route and keep the projection on every page.
              const sameList = (route: string) =>
                JSON.stringify(route.split('/').map(decodeURIComponent));
              if (sameList(nextEndpoint) !== sameList(path.split('?')[0])) break;
              url.searchParams.set('$select', DRAFT_ATTACHMENT_FIELDS);
            }
            const nextPath = nextEndpoint + url.search;
            const nextOptions = { ...options };

            const nextResponse = await graphClient.graphRequest(nextPath, nextOptions);
            if (nextResponse?.isError) {
              response = nextResponse;
              combinedResponse = undefined;
              break;
            }
            if (nextResponse?.content?.[0]?.text) {
              const nextJsonResponse = JSON.parse(nextResponse.content[0].text) as ODataPage;
              // A page that is not a collection cannot be merged. Falling through would
              // clear nextLink and stamp the short list as complete, so stop here and
              // leave nextLink set: result_has_more then reports the read as incomplete,
              // and this page's bytes stay out of the total.
              if (
                !Array.isArray(nextJsonResponse.value) ||
                (draftAttachmentProjection &&
                  (invalidDraftAttachmentPage(nextJsonResponse) ||
                    (nextResponse._meta?.http_status !== undefined &&
                      nextResponse._meta.http_status !== 200)))
              ) {
                logger.warn(
                  `Pagination stopped at page ${pageCount + 1}: response was not a collection`
                );
                break;
              }
              allItems = allItems.concat(nextJsonResponse.value);
              nextLink = nextJsonResponse['@odata.nextLink'];
              if (
                typeof totalResponseBytes === 'number' &&
                typeof nextResponse._meta?.response_bytes === 'number'
              ) {
                totalResponseBytes += nextResponse._meta.response_bytes;
              }
              if (nextJsonResponse['@odata.deltaLink']) {
                deltaLink = nextJsonResponse['@odata.deltaLink'];
              }
              pageCount++;
            } else {
              break;
            }
          }

          if (combinedResponse !== undefined) {
            if (pageCount >= maxPages) {
              logger.warn(`Reached maximum page limit (${maxPages}) for pagination`);
            }
            if (allItems.length >= maxItems) {
              logger.warn(
                `Reached maximum item limit (${maxItems}) for pagination — truncated at ${allItems.length} items`
              );
            }

            combinedResponse.value = allItems;
            // @odata.count is Graph's total for the filtered collection, so it is
            // left as page one reported it (it can exceed allItems.length when
            // maxPages/maxItems truncates the merge).
            // Keep the outstanding cursor whenever the merge stops early, including
            // configured limits, so callers can continue without replaying page one.
            if (nextLink) {
              combinedResponse['@odata.nextLink'] = nextLink;
            } else {
              delete combinedResponse['@odata.nextLink'];
            }
            // The client's metadata described page one. Now that pages are
            // merged, restate all three for the whole read.
            //
            // nextLink still being set means the loop stopped early: on maxPages,
            // on maxItems, or on a page it could not merge. Graph has more.
            response._meta = {
              ...response._meta,
              result_count: allItems.length,
              result_has_more: Boolean(nextLink),
              ...(totalResponseBytes !== undefined ? { response_bytes: totalResponseBytes } : {}),
            };
            if (deltaLink) {
              combinedResponse['@odata.deltaLink'] = deltaLink;
            }

            logger.info(
              `Pagination ${nextLink ? 'incomplete' : 'complete'}: collected ${allItems.length} items across ${pageCount} pages`
            );
          }
        }
      } catch (e) {
        logger.error(`Error during pagination: ${describeError(e)}`);
      }

      // Re-encode once in the configured format. Runs whenever page one parsed
      // (non-collection skip and mid-loop abort included), so a --toon client
      // never gets handed the forced-JSON body.
      if (combinedResponse !== undefined) {
        // Project before serialize(), not after: under --toon serialize() emits TOON and
        // parsing that back as JSON would throw, silently skipping the projection.
        const merged = applyMemberFilter(
          shouldProject ? applyProjection(combinedResponse) : combinedResponse
        );
        projectionHandled = shouldProject;
        response.content[0].text = graphClient.serialize(merged);
      }
    }

    // isError is re-tested: a failing page inside the merge loop replaces `response`
    // with the error result, which shouldProject (computed before the request) misses.
    if (shouldProject && !projectionHandled && !response?.isError && response?.content?.[0]?.text) {
      try {
        const parsed = JSON.parse(response.content[0].text);
        response.content[0].text = graphClient.serialize(
          applyMemberFilter(applyProjection(parsed))
        );
      } catch {
        // Body was not JSON after all; nothing to project.
      }
    }

    if (willProjectBatch && !response?.isError && response?.content?.[0]?.text) {
      try {
        const parsed = JSON.parse(response.content[0].text);
        response.content[0].text = graphClient.serialize(
          projectBatchSubresponses(parsed, batchRestricted)
        );
      } catch {
        // Body was not JSON after all; nothing to project.
      }
    }

    if (
      willFilterMembers &&
      !memberFilterHandled &&
      !response?.isError &&
      response?.content?.[0]?.text
    ) {
      try {
        response.content[0].text = graphClient.serialize(
          applyMemberFilter(JSON.parse(response.content[0].text))
        );
      } catch {
        // Body was not JSON after all; nothing to filter.
      }
    }

    if (response?.content?.[0]?.text) {
      const responseText = response.content[0].text;
      logger.info(`Response size: ${responseText.length} characters`);

      try {
        const jsonResponse = JSON.parse(responseText);
        if (jsonResponse.value && Array.isArray(jsonResponse.value)) {
          logger.info(`Response contains ${jsonResponse.value.length} items`);
        }
        if (jsonResponse['@odata.nextLink']) {
          logger.info(
            `Response has pagination nextLink: ${describeUrl(jsonResponse['@odata.nextLink'])}`
          );
        }
      } catch {
        // Non-JSON response
      }
    }

    // Convert McpResponse to CallToolResult with the correct structure
    const content: ContentItem[] = response.content.map((item) =>
      (item as { type: string }).type === 'resource'
        ? (item as unknown as ResourceContent)
        : { type: 'text' as const, text: item.text }
    );

    auditLog({
      event: 'tool.call',
      request_id: requestId,
      user_principal_name: upn,
      tool: tool.alias,
      http_method: httpMethod,
      status: response.isError ? 'error' : 'success',
      duration_ms: Date.now() - startTime,
      ...(targetResource ? { target_resource: targetResource } : {}),
      ...graphResponseAuditFields(response),
      ...recipientAuditFields(body),
    });

    // A tool that declares an output schema must answer structuredContent, so parse back
    // the JSON its text block already carries (--toon and the envelope paths declare no
    // schema; see lib/output-schema.ts).
    const structured =
      !response.isError && graphToolOutputSchema(tool, config, graphClient)
        ? structuredContentFromText(response.content[0]?.text, tool.alias)
        : undefined;

    return {
      content,
      _meta: response._meta,
      isError: response.isError,
      ...(structured ? { structuredContent: structured } : {}),
    };
  } catch (error) {
    const err = error as { name?: string; code?: string | number; status?: string | number };
    logger.error(`Error in tool ${tool.alias}: ${describeError(error)}`);
    auditLog({
      event: 'tool.call',
      request_id: requestId,
      user_principal_name: upn,
      tool: tool.alias,
      http_method: httpMethod,
      status: 'error',
      duration_ms: Date.now() - startTime,
      ...(targetResource ? { target_resource: targetResource } : {}),
      error_type: err?.name || 'Error',
      ...thrownErrorAuditFields(error),
      ...recipientAuditFields(body),
    });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: `Error in tool ${tool.alias}: ${(error as Error).message}`,
          }),
        },
      ],
      isError: true,
    };
  }
}

/**
 * Configuration for the two registration entry points. Named rather than positional: the
 * tail is a run of optional primitives, so a missed argument used to type-check while
 * silently shifting `allowedScopes` or `userFields` into the wrong slot.
 */
export interface GraphToolRegistrationOptions {
  eagerTools?: string[];
  /** Receives unavailable eager selections; hosts can deduplicate diagnostics across requests. */
  onUnavailableEagerTool?: (name: string) => void;
  readOnly?: boolean;
  /** --no-delete: hide every HTTP DELETE tool and graph-batch. */
  noDelete?: boolean;
  enabledTools?: string;
  orgMode?: boolean;
  appMode?: boolean;
  authManager?: AuthManager;
  multiAccount?: boolean;
  accountNames?: string[];
  allowedScopes?: string;
  httpMode?: boolean;
  userFields?: string;
  /** Point tools that have an endpoints.json mcpApp at their MCP Apps view. */
  mcpApps?: boolean;
  /** Reject tool calls containing unrecognized parameters instead of silently dropping them. */
  strictParams?: boolean;
}

/** What registerGraphTools passes to fit each tool into the connector definition budget. */
interface ToolBudgetContext {
  /** undefined = measure and report only; pruning is opt-in via the env var. */
  definitionBudget: number | undefined;
  /** Every setting besides static endpoint data that shapes a tool's paramSchema. */
  schemaFingerprint: string;
}

/**
 * Registers one Graph tool. With a budget context, the tool's served schema is measured
 * (and, when a ration is set, its body depth trimmed) and the fit is returned; without
 * one, as for eager tools in discovery mode, the schema registers as generated.
 */
function registerGraphToolWithMcp(
  server: McpServer,
  tool: (typeof allEndpoints)[number],
  endpointConfig: EndpointConfig | undefined,
  graphClient: GraphClient,
  options: GraphToolRegistrationOptions,
  budget?: ToolBudgetContext,
  availableTools?: GraphToolRegistry
): BudgetFitResult | undefined {
  const { authManager, multiAccount = false, accountNames = [] } = options;
  const strictParams = resolveStrictParams(options.strictParams);
  const userFields = parseUserFields(options.userFields);
  const paramSchema: Record<string, z.ZodTypeAny> = {};
  const bodyParamNames: string[] = [];
  if (tool.parameters && tool.parameters.length > 0) {
    for (const param of tool.parameters) {
      if (param.type === 'Query') {
        const schema = queryParameterSchema(param.name, param.schema || z.any(), endpointConfig);
        if (schema) paramSchema[param.name] = schema;
        continue;
      }
      // Lenient Body validation, or the SDK strips a flattened body value to {} (#569)
      if (param.type === 'Body' && param.schema) {
        paramSchema[param.name] = lenientBodySchema(param.schema as z.ZodTypeAny);
        bodyParamNames.push(param.name);
      } else {
        paramSchema[param.name] = param.schema || z.any();
      }
    }
  }

  if (endpointConfig?.bodyParams) {
    Object.assign(paramSchema, bodyParamSchemas(endpointConfig.bodyParams));
  }

  // Extract path parameters from the path pattern (e.g., :todoTaskListId from /me/todo/lists/:todoTaskListId/tasks)
  // The generated client omits these from tool.parameters, so we add them manually.
  const pathParamMatches = tool.path.matchAll(/:([a-zA-Z]+)/g);
  for (const match of pathParamMatches) {
    const pathParamName = match[1];
    if (!(pathParamName in paramSchema)) {
      paramSchema[pathParamName] = z.string().describe(describePathParam(pathParamName, tool.path));
    }
  }

  // Endpoints with a configured acceptType get a synthetic, optional `Accept` param.
  // The generated client declares no Accept header anywhere, so without this the
  // caller has no way to reach the alternate representation of the resource — the
  // configured default would be the only value the server can ever send.
  if (endpointConfig?.acceptType && paramSchema['Accept'] === undefined) {
    paramSchema['Accept'] = acceptValueSchema().describe(
      getAcceptParamDescription(endpointConfig.acceptType)
    );
  }

  if (
    endpointConfig?.supportsIfMatch &&
    !Object.keys(paramSchema).some((name) => name.toLowerCase() === 'if-match')
  ) {
    paramSchema['If-Match'] = z.string().optional().describe(IF_MATCH_PARAM_DESCRIPTION);
  }

  if (endpointConfig?.blobOutput && paramSchema['fileName'] === undefined) {
    paramSchema['fileName'] = z
      .string()
      .optional()
      .describe(
        'Name of the file, used as the last segment of the returned resource URI when the server runs with blob output. Optional.'
      );
  }

  if (isFetchAllPagesApplicable(tool)) {
    const maxPages = getMaxPages();
    paramSchema['fetchAllPages'] = z
      .boolean()
      .optional()
      .describe(
        getFetchAllPagesParamDescription(
          maxPages,
          endpointConfig,
          (tool.parameters ?? []).map((p) => p.name)
        )
      );
  }

  if (endpointConfig?.nameFilter) {
    paramSchema['name'] = z.string().optional().describe(MEMBER_NAME_PARAM_DESCRIPTION);
  }

  if (isSkiptokenApplicable(tool, Object.keys(paramSchema), endpointConfig)) {
    paramSchema['skiptoken'] = z.string().optional().describe(SKIPTOKEN_PARAM_DESCRIPTION);
  }

  // Replaces any generated `token` too, whose description does not say what to pass
  if (endpointConfig?.deltaToken) {
    paramSchema['token'] = z
      .string()
      .optional()
      .describe(getDeltaTokenParamDescription(endpointConfig.deltaToken));
  }

  // Add account parameter for multi-account mode.
  // Layer 2: Account names are surfaced in the description (not as a strict enum) so the LLM
  // sees available accounts upfront without a round-trip, but accounts added mid-session via
  // --login are still accepted — getTokenForAccount() handles validation at runtime.
  if (multiAccount) {
    paramSchema['account'] = z
      .string()
      .optional()
      .describe(getAccountParamDescription(accountNames));
  }

  // Add includeHeaders parameter for all tools to capture ETags and other headers
  paramSchema['includeHeaders'] = z
    .boolean()
    .optional()
    .describe('Include response headers (including ETag) in the response metadata');

  // Add excludeResponse parameter to only return success/failure indication
  paramSchema['excludeResponse'] = z
    .boolean()
    .optional()
    .describe('Exclude the full response body and only return success or failure indication');

  // Destructive tools (POST except readOnly, PATCH, PUT, DELETE) require an
  // explicit `confirm: true` server-side gate. See isDestructiveOperation +
  // executeGraphTool for the enforcement; surface the param in the schema so
  // the LLM/agent sees it upfront.
  const destructive = isDestructiveOperation(tool.method, endpointConfig);
  if (destructive) {
    paramSchema['confirm'] = z.boolean().optional().describe(CONFIRM_PARAM_DESCRIPTION);
  }

  // Add timezone parameter for calendar endpoints that support it
  if (endpointConfig?.supportsTimezone) {
    paramSchema['timezone'] = z.string().optional().describe(getTimezoneParamDescription());
  }

  // Add expandExtendedProperties parameter for calendar endpoints that support it
  if (endpointConfig?.supportsExpandExtendedProperties) {
    paramSchema['expandExtendedProperties'] = z
      .boolean()
      .optional()
      .describe(EXPAND_EXTENDED_PROPERTIES_PARAM_DESCRIPTION);
  }

  // Build the tool description, optionally appending LLM tips
  let toolDescription = withApiVersionPrefix(
    (endpointConfig?.descriptionOverride ?? tool.description) ||
      `Execute ${tool.method.toUpperCase()} request to ${tool.path}`,
    endpointConfig
  );
  if (endpointConfig?.llmTip) {
    toolDescription += `\n\n💡 TIP: ${endpointConfig.llmTip}`;
  }

  // An endpoint marked readOnly in endpoints.json (e.g. a POST query like
  // copilot-retrieve) is a read-only operation despite its write verb, so derive
  // the hints from that flag rather than the HTTP method alone — otherwise a
  // read-only query lands as destructiveHint:true and clients mis-rank it.
  const isReadOnlyTool = tool.method.toUpperCase() === 'GET' || endpointConfig?.readOnly === true;

  // A connector is served a bounded total of input-schema bytes, charged in
  // alphabetical order, and a tool that no longer fits is skipped whole - so an
  // oversized write schema costs us unrelated tools later in the alphabet. Measure what
  // each tool costs; when a ration is set, trim the body depth of the few tools that
  // overflow it and register the rest byte-for-byte unchanged. Memoised per tool: HTTP
  // mode re-registers everything on every request, and the measuring pass is the
  // expensive part of registration.
  const fit = budget
    ? fitToolDefinitionToBudget(
        paramSchema,
        bodyParamNames,
        budget.definitionBudget ?? Number.POSITIVE_INFINITY,
        `${budget.schemaFingerprint}|${tool.alias}`
      )
    : undefined;

  const appBinding = options.mcpApps ? endpointConfig?.mcpApp : undefined;
  const appMeta = appBinding ? mcpAppToolMeta(appBinding, tool.alias) : undefined;
  const outputSchema = graphToolOutputSchema(tool, endpointConfig, graphClient);

  // .loose() object, not a raw shape - the SDK wraps raw shapes in z.object()
  // and strips unknown keys before the handler runs, which is exactly how #569's
  // flattened subject/toRecipients got lost
  server.registerTool(
    tool.alias,
    {
      title: tool.alias,
      description: toolDescription,
      inputSchema: withServedInputSchema(
        z.object(fit?.paramSchema ?? paramSchema).loose(),
        tool.alias
      ),
      // The operation's success-response schema, for the read-only tools whose result is
      // the Graph body (opt-in; see lib/output-schema.ts). executeGraphTool asks the
      // same function, so a tool that declares one always answers structuredContent.
      ...(outputSchema ? { outputSchema } : {}),
      annotations: {
        title: tool.alias,
        readOnlyHint: isReadOnlyTool,
        destructiveHint: endpointConfig?.destructive ?? destructive,
        openWorldHint: true, // All tools call Microsoft Graph API
      },
      ...(appMeta ? { _meta: appMeta } : {}),
    },
    async (params: Record<string, unknown>) => {
      if (appMeta && params.excludeResponse === true) {
        const viewParams = { ...params, excludeResponse: false };
        return mcpAppResultWithoutBody(
          await executeGraphTool(
            tool,
            endpointConfig,
            graphClient,
            viewParams,
            authManager,
            userFields,
            strictParams,
            availableTools
          )
        );
      }
      return executeGraphTool(
        tool,
        endpointConfig,
        graphClient,
        params,
        authManager,
        userFields,
        strictParams,
        availableTools
      );
    }
  );
  if (options.mcpApps) {
    const schema = fit?.paramSchema ?? paramSchema;
    const inventory =
      endpointConfig?.supportsDraftAttachmentInventory &&
      schema.select?.safeParse(DRAFT_ATTACHMENT_FIELDS.split(',')).success;
    noteMcpAppTool(
      server,
      tool.alias,
      appMeta ? appBinding : undefined,
      inventory ? schema.fetchAllPages?.safeParse(true).success === true : undefined
    );
  }
  return fit;
}

export function registerGraphTools(
  server: McpServer,
  graphClient: GraphClient,
  options: GraphToolRegistrationOptions = {}
): number {
  const {
    readOnly = false,
    noDelete = false,
    enabledTools: enabledToolsPattern,
    orgMode = false,
    appMode = false,
    authManager,
    multiAccount = false,
    accountNames = [],
    allowedScopes: allowedScopesValue,
    httpMode = false,
    userFields: userFieldsValue,
  } = options;
  const userFields = parseUserFields(userFieldsValue);
  const strictParams = resolveStrictParams(options.strictParams);
  let enabledToolsRegex: RegExp | undefined;
  if (enabledToolsPattern) {
    try {
      enabledToolsRegex = new RegExp(enabledToolsPattern, 'i');
      logger.info(`Tool filtering enabled with pattern: ${enabledToolsPattern}`);
    } catch {
      logger.error(`Invalid tool filter regex pattern: ${enabledToolsPattern}. Ignoring filter.`);
    }
  }

  let registeredCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  const allowedScopes = parseAllowedScopes(allowedScopesValue);
  const disabledByAllowedScopes: DisabledToolScope[] = [];
  const scopeMode = scopeModeFor({ orgMode, appMode });
  const deniedTools = collectDeniedToolPolicies({
    readOnly,
    noDelete,
    scopeMode,
    enabledToolsRegex,
    allowedScopesValue,
    httpMode,
  });
  // What the connector budget is charged for the Graph tools, summed as they register.
  let servedSchemaBytes = 0;
  const definitionBudget = getToolDefinitionBudget();
  // Keys the fit cache, so a process that flips one of these (tests do) never reuses a
  // stale fit. Mirror every env read the schema build makes: budget, account list,
  // fetchAllPages presence (MS365_MCP_ALLOW_PAGINATION), its page cap and the default time
  // zone named in the timezone description.
  const budgetContext: ToolBudgetContext = {
    definitionBudget,
    schemaFingerprint: [
      definitionBudget ?? 'unrationed',
      multiAccount ? accountNames.join('\0') : '',
      paginationAllowed(),
      getMaxPages(),
      getDefaultTimezone() ?? '',
    ].join('|'),
  };
  const prunedForBudget: PrunedForBudget[] = [];
  const registeredGraphTools = new Map<
    string,
    { tool: (typeof allEndpoints)[number]; config: EndpointConfig | undefined }
  >();

  for (const tool of allEndpoints) {
    const endpointConfig = endpointsData.find((e) => e.toolName === tool.alias);
    if (!isEndpointInScopeMode(endpointConfig, scopeMode)) {
      logger.info(`Skipping tool ${tool.alias} - not available in ${scopeMode} mode`);
      skippedCount++;
      continue;
    }

    if (!isOperationAllowed(tool.method, endpointConfig, { readOnly, noDelete })) {
      logger.info(`Skipping ${tool.alias} in ${readOnly ? 'read-only' : 'no-delete'} mode`);
      skippedCount++;
      continue;
    }

    if (enabledToolsRegex && !enabledToolsRegex.test(tool.alias)) {
      logger.info(`Skipping tool ${tool.alias} - doesn't match filter pattern`);
      skippedCount++;
      continue;
    }

    const missingScopes =
      allowedScopes !== undefined && !endpointConfig
        ? ['endpoint scope metadata']
        : getMissingAllowedScopesForGroups(
            getEndpointScopeGroups(endpointConfig, scopeMode),
            allowedScopes
          );
    if (missingScopes.length > 0) {
      disabledByAllowedScopes.push({ toolName: tool.alias, missingScopes });
      skippedCount++;
      continue;
    }

    try {
      // Fitting runs inside registration, so a tool whose schema cannot be measured or
      // trimmed fails alone instead of aborting the whole surface.
      const fit = registerGraphToolWithMcp(
        server,
        tool,
        endpointConfig,
        graphClient,
        { ...options, strictParams },
        budgetContext,
        registeredGraphTools
      );
      registeredGraphTools.set(tool.alias, { tool, config: endpointConfig });
      if (fit) {
        servedSchemaBytes += fit.bytesAfter;
        if (fit.appliedStrategy !== null) {
          prunedForBudget.push({
            toolName: tool.alias,
            depth: fit.appliedStrategy.maxDepth,
            describeDepth: fit.appliedStrategy.describeDepth,
            bytesBefore: fit.bytesBefore,
            bytesAfter: fit.bytesAfter,
            bodyWentOpaque: fit.bodyWentOpaque,
          });
        }
      }
      registeredCount++;
    } catch (error) {
      logger.error(`Failed to register tool ${tool.alias}: ${(error as Error).message}`);
      failedCount++;
    }
  }

  if (multiAccount) {
    logger.info('Multi-account mode: "account" parameter injected into all tool schemas');
  }

  if (disabledByAllowedScopes.length > 0) {
    logger.info(
      `Allowed scopes disabled ${disabledByAllowedScopes.length} Graph tools: ${formatDisabledToolsForLog(disabledByAllowedScopes)}`
    );
  }

  const utilityCtx: UtilityToolContext = {
    graphClient,
    authManager,
    multiAccount,
    accountNames,
    userFields,
    strictParams,
  };
  for (const utility of UTILITY_TOOLS) {
    if (!isUtilityToolAvailable(utility, { readOnly, httpMode, scopeMode })) continue;
    if (enabledToolsRegex && !enabledToolsRegex.test(utility.name)) continue;
    try {
      // Utility schemas are small and never pruned, but the connector charges for them
      // like any other tool, so they belong in the total. Measure the strict object that
      // gets registered, not a loose one.
      const utilitySchema = z.object(utility.buildSchema(utilityCtx));
      const inputSchema = strictParams ? utilitySchema.strict() : utilitySchema;
      servedSchemaBytes += measureInputSchemaBytes(inputSchema);
      registerUtilityToolWithMcp(server, utility, utilityCtx, inputSchema);
      registeredCount++;
    } catch (error) {
      logger.error(`Failed to register tool ${utility.name}: ${(error as Error).message}`);
      failedCount++;
    }
  }

  // The per-tool ration is a means; this total is the constraint that actually decides
  // whether a tool is served by a hosted connector, so report it whether or not pruning
  // is enabled — but once per surface, not once per request: HTTP mode registers on
  // every POST.
  const surfaceKey = [
    budgetContext.schemaFingerprint,
    readOnly,
    noDelete,
    scopeMode,
    enabledToolsPattern ?? '',
    allowedScopesValue ?? '',
    httpMode,
  ].join('|');
  if (!budgetSummaryLogged.has(surfaceKey)) {
    budgetSummaryLogged.add(surfaceKey);
    logBudgetSummary(servedSchemaBytes, prunedForBudget, definitionBudget, httpMode);
  }

  // Layer 3 (list-accounts tool) is registered by registerAuthTools in auth-tools.ts.
  // It is the canonical owner of account discovery — no duplicate registration here.

  logger.info(
    `Tool registration complete: ${registeredCount} registered, ${skippedCount} skipped, ${failedCount} failed`
  );
  if (options.mcpApps) registerMcpAppViews(server);
  installDeniedToolAuditHandler(server, deniedTools);
  return registeredCount;
}

/** Surfaces whose budget summary has already been logged in this process. */
const budgetSummaryLogged = new Set<string>();

type PrunedForBudget = {
  toolName: string;
  depth: number;
  describeDepth: number;
  bytesBefore: number;
  bytesAfter: number;
  bodyWentOpaque: boolean;
};

function logBudgetSummary(
  servedSchemaBytes: number,
  prunedForBudget: readonly PrunedForBudget[],
  budget: number | undefined,
  httpMode: boolean
): void {
  const connectorShare = ((servedSchemaBytes / CONNECTOR_DEFINITION_BUDGET) * 100).toFixed(1);
  logger.info(
    `Tool input schemas total ${servedSchemaBytes} bytes as served by tools/list, ${connectorShare}% of the ${CONNECTOR_DEFINITION_BUDGET}-byte budget of a hosted connector`
  );
  // Only a hosted connector admits tools against that budget. Over stdio every tool is
  // served whatever the total, so warning there would report drops that never happen.
  if (httpMode && servedSchemaBytes > CONNECTOR_DEFINITION_BUDGET) {
    const remedy =
      budget === undefined
        ? `Set MS365_MCP_TOOL_DEFINITION_BUDGET=${DEFAULT_TOOL_DEFINITION_BUDGET} to trim oversized request bodies, use --discovery, narrow --enabled-tools, or split the surface across two connectors.`
        : `Lower MS365_MCP_TOOL_DEFINITION_BUDGET, use --discovery, narrow --enabled-tools, or split the surface across two connectors.`;
    logger.warn(
      `Served tool schemas exceed the ${CONNECTOR_DEFINITION_BUDGET}-byte budget of a hosted connector by ${servedSchemaBytes - CONNECTOR_DEFINITION_BUDGET} bytes. ` +
        `Such a connector admits tools alphabetically, so the tail of the alphabet will be silently omitted. ` +
        remedy
    );
  }

  if (budget !== undefined && prunedForBudget.length > 0) {
    const saved = prunedForBudget.reduce((n, p) => n + (p.bytesBefore - p.bytesAfter), 0);
    const stillOver = prunedForBudget.filter((p) => p.bytesAfter > budget);
    logger.info(
      `Body schemas trimmed on ${prunedForBudget.length} tools to fit the ${budget}-byte definition budget, saving ${saved} bytes: ` +
        prunedForBudget
          .map(
            (p) =>
              `${p.toolName}(d${p.depth}/desc${p.describeDepth} ${p.bytesBefore}->${p.bytesAfter})`
          )
          .join(', ')
    );

    // Losing field names is the only outcome that leaves a model guessing what the body
    // accepts, so it is reported separately from ordinary depth trimming.
    const opaque = prunedForBudget.filter((p) => p.bodyWentOpaque);
    if (opaque.length > 0) {
      logger.warn(
        `${opaque.length} tools had their body collapsed to an open object, so callers see no field names: ` +
          opaque.map((p) => p.toolName).join(', ') +
          `. Raise MS365_MCP_TOOL_DEFINITION_BUDGET to keep their schemas.`
      );
    }

    if (stillOver.length > 0) {
      // Registered anyway - a working oversized tool beats a missing one. Overshooting
      // the per-tool ration is not itself fatal; it eats into the connector total, which
      // the aggregate line above is what actually reports on.
      logger.warn(
        `${stillOver.length} tools remain above the ${budget}-byte ration at minimum depth and spend more of the connector budget than planned: ` +
          stillOver.map((p) => `${p.toolName}(${p.bytesAfter})`).join(', ')
      );
    }
  }
}

export function buildToolsRegistry(
  access: boolean | ToolAccess,
  mode: boolean | ScopeMode,
  enabledToolsRegex?: RegExp,
  allowedScopesValue?: string,
  disabledByAllowedScopes: Array<{ toolName: string; missingScopes: string[] }> = []
): Map<string, { tool: (typeof api.endpoints)[0]; config: EndpointConfig | undefined }> {
  const toolsMap = new Map<
    string,
    { tool: (typeof api.endpoints)[0]; config: EndpointConfig | undefined }
  >();
  const allowedScopes = parseAllowedScopes(allowedScopesValue);
  // A bare boolean is the read-only flag, as callers passed before --no-delete.
  const toolAccess: ToolAccess = typeof access === 'boolean' ? { readOnly: access } : access;

  for (const tool of allEndpoints) {
    const endpointConfig = endpointsData.find((e) => e.toolName === tool.alias);

    if (!isEndpointInScopeMode(endpointConfig, mode)) {
      continue;
    }

    if (!isOperationAllowed(tool.method, endpointConfig, toolAccess)) {
      continue;
    }

    if (enabledToolsRegex && !enabledToolsRegex.test(tool.alias)) {
      continue;
    }

    const missingScopes =
      allowedScopes !== undefined && !endpointConfig
        ? ['endpoint scope metadata']
        : getMissingAllowedScopesForGroups(
            getEndpointScopeGroups(endpointConfig, mode),
            allowedScopes
          );
    if (missingScopes.length > 0) {
      disabledByAllowedScopes.push({ toolName: tool.alias, missingScopes });
      continue;
    }

    toolsMap.set(tool.alias, { tool, config: endpointConfig });
  }

  return toolsMap;
}

/**
 * Builds a BM25 index over the tool registry. Name tokens are weighted 3x and llmTip
 * tokens 2x via repetition, so a tool whose name matches the query outranks one that
 * merely mentions the query term in its Microsoft-supplied description.
 */
export function buildDiscoverySearchIndex(
  toolsRegistry: ReturnType<typeof buildToolsRegistry>,
  utilityTools: readonly UtilityTool[] = []
): DiscoverySearchIndex {
  // Cap contribution from the `description` and `llmTip` fields so a verbose llmTip
  // (e.g. the KQL search-syntax guide on list-mail-messages, ~300 tokens) doesn't
  // inflate a tool's doc length and crush BM25's length normalization. Names and
  // paths are short and reliable, so they stay uncapped and are repeated to carry
  // the bulk of the ranking signal. Tip excerpt (12 tokens) is enough to capture
  // the first "what this tool does" phrase without swamping the doc.
  const TIP_EXCERPT_TOKENS = 12;
  const DESC_CAP_TOKENS = 40;
  const docs: Array<{ id: string; tokens: string[] }> = [];
  const nameTokens = new Map<string, Set<string>>();
  for (const [name, { tool, config }] of toolsRegistry) {
    const nt = tokenize(name);
    nameTokens.set(name, new Set(nt));
    const pathTokens = tokenize(tool.path);
    const descTokens = tokenize(config?.descriptionOverride ?? tool.description).slice(
      0,
      DESC_CAP_TOKENS
    );
    const tipTokens = tokenize(config?.llmTip).slice(0, TIP_EXCERPT_TOKENS);
    const tokens = [
      ...nt,
      ...nt,
      ...nt,
      ...nt,
      ...nt,
      ...pathTokens,
      ...pathTokens,
      ...tipTokens,
      ...descTokens,
    ];
    docs.push({ id: name, tokens });
  }
  for (const utility of utilityTools) {
    const nt = tokenize(utility.name);
    nameTokens.set(utility.name, new Set(nt));
    const pathTokens = tokenize(utility.path);
    const keywordTokens = tokenize(utility.searchKeywords);
    const descTokens = tokenize(utility.description).slice(0, DESC_CAP_TOKENS);
    const tokens = [
      ...nt,
      ...nt,
      ...nt,
      ...nt,
      ...nt,
      ...pathTokens,
      ...pathTokens,
      ...keywordTokens,
      ...keywordTokens,
      ...descTokens,
    ];
    docs.push({ id: utility.name, tokens });
  }
  return { bm25: buildBM25Index(docs), nameTokens };
}

/**
 * BM25 + a "name precision" bonus: reward tools whose names contain a high fraction
 * of the query tokens (and consist mostly of query-matching tokens). This counteracts
 * cases where a tool with a longer or more off-topic description outranks a tool
 * whose name directly matches — a common problem because many endpoint descriptions
 * are the wrong Graph prose pasted in.
 */
export function scoreDiscoveryQuery(
  query: string,
  index: DiscoverySearchIndex
): Array<{ id: string; score: number }> {
  const queryTokenSet = new Set(tokenize(query));
  if (queryTokenSet.size === 0) return [];
  const ranked = scoreQuery(query, index.bm25);
  const NAME_BONUS_WEIGHT = 2;
  for (const r of ranked) {
    const nt = index.nameTokens.get(r.id);
    if (!nt || nt.size === 0) continue;
    let matchedIdf = 0;
    let matchedCount = 0;
    for (const qt of queryTokenSet) {
      if (nt.has(qt)) {
        matchedCount++;
        matchedIdf += index.bm25.idf.get(qt) ?? 0;
      }
    }
    if (matchedCount === 0) continue;
    const precision = matchedCount / nt.size;
    r.score += precision * matchedIdf * NAME_BONUS_WEIGHT;
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

/** Validate configured names before HTTP listeners start; retained at registration for direct callers. */
export function validateEagerToolNames(names: readonly string[]): void {
  const knownNames = new Set([
    ...allEndpoints.map((t) => t.alias),
    ...UTILITY_TOOLS.map((t) => t.name),
  ]);
  const unknown = names.filter((name) => !knownNames.has(name));
  if (unknown.length > 0) throw new Error(`Unknown eager tool names: ${unknown.join(', ')}`);
}

export function registerDiscoveryTools(
  server: McpServer,
  graphClient: GraphClient,
  options: GraphToolRegistrationOptions = {}
): void {
  const {
    readOnly = false,
    noDelete = false,
    enabledTools,
    orgMode = false,
    appMode = false,
    authManager,
    multiAccount = false,
    accountNames = [],
    allowedScopes: allowedScopesValue,
    httpMode = false,
    userFields: userFieldsValue,
  } = options;
  const eagerNames = new Set(options.eagerTools ?? []);
  validateEagerToolNames([...eagerNames]);
  const userFields = parseUserFields(userFieldsValue);
  const strictParams = resolveStrictParams(options.strictParams);
  let enabledToolsRegex: RegExp | undefined;
  if (enabledTools) {
    try {
      enabledToolsRegex = new RegExp(enabledTools, 'i');
      logger.info(`Discovery mode: filtering tools with pattern ${enabledTools}`);
    } catch (error) {
      logger.error(
        `Invalid --enabled-tools regex ${JSON.stringify(enabledTools)} — ignoring filter: ${(error as Error).message}`
      );
    }
  }

  const disabledByAllowedScopes: Array<{ toolName: string; missingScopes: string[] }> = [];
  const scopeMode = scopeModeFor({ orgMode, appMode });
  const deniedTools = collectDeniedToolPolicies({
    readOnly,
    noDelete,
    scopeMode,
    enabledToolsRegex,
    allowedScopesValue,
    httpMode,
  });
  const toolsRegistry = buildToolsRegistry(
    { readOnly, noDelete },
    scopeMode,
    enabledToolsRegex,
    allowedScopesValue,
    disabledByAllowedScopes
  );
  if (disabledByAllowedScopes.length > 0) {
    logger.info(
      `Discovery mode: allowed scopes disabled ${disabledByAllowedScopes.length} Graph tools: ${formatDisabledToolsForLog(disabledByAllowedScopes)}`
    );
  }
  const utilityTools = UTILITY_TOOLS.filter((u) => {
    if (!isUtilityToolAvailable(u, { readOnly, httpMode, scopeMode })) return false;
    if (enabledToolsRegex && !enabledToolsRegex.test(u.name)) return false;
    return true;
  });
  const utilityCtx: UtilityToolContext = {
    graphClient,
    authManager,
    multiAccount,
    accountNames,
    userFields,
    strictParams,
  };
  // Eager selection changes presentation only. The discovery catalogue remains complete,
  // and the existing availability filters run before either execution path is exposed.
  for (const name of eagerNames) {
    try {
      const entry = toolsRegistry.get(name);
      if (entry) {
        registerGraphToolWithMcp(
          server,
          entry.tool,
          entry.config,
          graphClient,
          { ...options, strictParams },
          undefined,
          toolsRegistry
        );
        continue;
      }
      const utility = utilityTools.find((tool) => tool.name === name);
      if (utility) {
        registerUtilityToolWithMcp(server, utility, utilityCtx);
        continue;
      }
      if (options.onUnavailableEagerTool) options.onUnavailableEagerTool(name);
      else logger.info(`Eager tool ${name} is unavailable under the current filters or transport`);
    } catch (error) {
      logger.error(`Failed to register eager tool ${name}: ${(error as Error).message}`);
    }
  }
  // Only eager tools are registered directly, so only they get views and fill their roles
  if (options.mcpApps) registerMcpAppViews(server);
  const searchIndex = buildDiscoverySearchIndex(toolsRegistry, utilityTools);
  const totalCount = toolsRegistry.size + utilityTools.length;
  logger.info(
    `Discovery mode: ${totalCount} tools (${toolsRegistry.size} Graph + ${utilityTools.length} utility)`
  );

  const utilityByName = new Map(utilityTools.map((u) => [u.name, u]));

  const categoryNames = Object.keys(TOOL_CATEGORIES).join(', ');

  const toResultEntry = (name: string) => {
    const entry = toolsRegistry.get(name);
    if (entry) {
      const { tool, config } = entry;
      return {
        name,
        method: tool.method.toUpperCase(),
        path: tool.path,
        description: withApiVersionPrefix(
          (config?.descriptionOverride ?? tool.description) ||
            `${tool.method.toUpperCase()} ${tool.path}`,
          config
        ),
        ...(config?.llmTip ? { llmTip: config.llmTip } : {}),
      };
    }
    const utility = utilityByName.get(name);
    if (utility) {
      return {
        name: utility.name,
        method: utility.method,
        path: utility.path,
        description: utility.description,
      };
    }
    return null;
  };

  server.registerTool(
    'search-tools',
    {
      description: `Search through ${totalCount} tools (${toolsRegistry.size} Microsoft Graph API operations + ${utilityTools.length} server utilities like download-bytes). Ranks results by BM25 over tool name, llmTip, description, and path. After picking a tool, call get-tool-schema for parameters, then execute-tool.`,
      inputSchema: withServedInputSchema(
        z.object({
          query: z
            .string()
            .optional()
            .describe(
              'Natural-language query. Tokenized and BM25-ranked. E.g. "send email", "download photo", "list unread messages".'
            ),
          category: z
            .string()
            .optional()
            .describe(`Optional pre-filter by category: ${categoryNames}`),
          limit: z.number().optional().describe('Maximum results (default: 10, max: 50)'),
        }),
        'search-tools'
      ),
      annotations: {
        title: 'search-tools',
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async ({ query, category, limit = 10 }) => {
      const maxLimit = Math.min(Math.max(limit, 1), 50);
      const categoryDef = category ? TOOL_CATEGORIES[category] : undefined;
      const categoryFilter = (name: string) => !categoryDef || categoryDef.pattern.test(name);

      let orderedNames: string[];
      if (query && query.trim().length > 0) {
        const ranked = scoreDiscoveryQuery(query, searchIndex);
        orderedNames = ranked.map((r) => r.id).filter(categoryFilter);
      } else {
        orderedNames = [...toolsRegistry.keys(), ...utilityTools.map((u) => u.name)].filter(
          categoryFilter
        );
      }

      const tools = orderedNames.slice(0, maxLimit).map(toResultEntry).filter(Boolean);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                found: tools.length,
                total: totalCount,
                tools,
                tip: 'Call get-tool-schema(tool_name) to see parameters before invoking execute-tool.',
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'get-tool-schema',
    {
      description:
        'Returns the full parameter schema (name, placement, required, JSON Schema) for a tool discovered via search-tools. Call this before execute-tool so you know what parameters to pass and what enum values are valid.',
      inputSchema: withServedInputSchema(
        z.object({
          tool_name: z.string().describe('Exact tool name from search-tools (e.g. "send-mail")'),
        }),
        'get-tool-schema'
      ),
      annotations: {
        title: 'get-tool-schema',
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ tool_name }) => {
      const entry = toolsRegistry.get(tool_name);
      if (entry) {
        const schema = describeToolSchema(entry.tool, entry.config, { multiAccount, accountNames });
        return {
          content: [{ type: 'text', text: JSON.stringify(schema) }],
        };
      }
      const utility = utilityByName.get(tool_name);
      if (utility) {
        const schema = describeUtilityToolSchema(utility, utilityCtx);
        return {
          content: [{ type: 'text', text: JSON.stringify(schema) }],
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: `Tool not found: ${tool_name}`,
              tip: 'Use search-tools to find available tools.',
            }),
          },
        ],
        isError: true,
      };
    }
  );

  server.registerTool(
    'execute-tool',
    {
      description:
        'Execute a Microsoft Graph API tool by name. Workflow: search-tools → get-tool-schema → execute-tool. Call get-tool-schema first for any tool you have not seen before — passing the wrong shape to parameters will fail validation or return a Graph 400. ' +
        (paginationAllowed()
          ? 'For list endpoints, prefer modest $top plus $select; when the answer needs every item, pass fetchAllPages: true, still with $select/$filter.'
          : 'For list endpoints, prefer modest $top plus $select.') +
        ' A response with @odata.nextLink is not the whole collection.',
      inputSchema: withServedInputSchema(
        z.object({
          tool_name: z
            .string()
            .describe('Name of the tool to execute (e.g., "list-mail-messages")'),
          parameters: z
            .record(z.string(), z.any())
            .optional()
            .describe(
              'Parameters shaped per get-tool-schema. Path/query/header params go at the top level; request bodies go under "body".'
            ),
        }),
        'execute-tool'
      ),
      annotations: {
        title: 'execute-tool',
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async ({ tool_name, parameters = {} }) => {
      const toolData = toolsRegistry.get(tool_name);
      if (toolData) {
        return executeGraphTool(
          toolData.tool,
          toolData.config,
          graphClient,
          parameters,
          authManager,
          userFields,
          strictParams,
          toolsRegistry
        );
      }
      const utility = utilityByName.get(tool_name);
      if (utility) {
        return executeUtilityTool(utility, utilityCtx, parameters);
      }
      const deniedPolicy = deniedTools.get(tool_name);
      if (deniedPolicy) {
        auditToolDenied(deniedPolicy, parameters);
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: `Tool not found: ${tool_name}`,
              tip: 'Use search-tools to find available tools.',
            }),
          },
        ],
        isError: true,
      };
    }
  );

  installDeniedToolAuditHandler(server, deniedTools);

  // Layer 3 (list-accounts) is registered by registerAuthTools — no duplicate here.
}

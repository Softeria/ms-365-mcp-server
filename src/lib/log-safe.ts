// Log descriptions that carry operational metadata only. Tool parameters,
// request bodies, paths, query strings, upstream error messages and crash
// dumps can hold the text of a user's mail, calendar entries and file names;
// none of that belongs in a log file or in a console stream a platform
// collects. Nothing here copies a string it was given: it reports counts,
// sizes, numbers, and names only when they are on a fixed list.
//
// MS365_MCP_REDACT_PII=false is the opt-out for local debugging: then the
// helpers return values in full.

import { redactionEnabled } from './log-redactor.js';

const MAX_LISTED = 40;

// Parameter names a tool call can carry that say nothing about the user's data.
const KNOWN_PARAM_NAMES = new Set([
  'top',
  'skip',
  'skiptoken',
  'search',
  'filter',
  'count',
  'orderby',
  'select',
  'expand',
  'fetchAllPages',
  'includeHeaders',
  'excludeResponse',
  'includeHiddenMessages',
  'confirm',
  'timezone',
  'expandExtendedProperties',
  'body',
  'rawResponse',
  'blobOutput',
  'forceJsonOutput',
  'method',
  'apiVersion',
  'queryParams',
  'headers',
  'accessToken',
  'maxChars',
  'maxRecipients',
  'maxPages',
  'maxItems',
  'messageId',
  'messageIds',
  'mailFolderId',
  'folderId',
  'eventId',
  'calendarId',
  'contactId',
  'contactFolderId',
  'attachmentId',
  'driveId',
  'driveItemId',
  'itemId',
  'siteId',
  'listId',
  'userId',
  'teamId',
  'channelId',
  'chatId',
  'planId',
  'taskId',
  'bucketId',
  'notebookId',
  'sectionId',
  'pageId',
  'subscriptionId',
  'target',
  'name',
  'contentType',
  'If-Match',
  'Prefer',
  'outputFormat',
  'skipEncoding',
]);

// Fixed words of Microsoft Graph paths. Any other segment is an id, a file name or
// an address and is shown as {…}.
const KNOWN_PATH_SEGMENTS = new Set([
  'v1.0',
  'beta',
  'me',
  'users',
  'messages',
  'mailFolders',
  'childFolders',
  'attachments',
  'events',
  'calendar',
  'calendars',
  'calendarView',
  'calendarGroups',
  'instances',
  'contacts',
  'contactFolders',
  'drive',
  'drives',
  'items',
  'root',
  'children',
  'content',
  'thumbnails',
  'delta',
  'search',
  'sites',
  'lists',
  'columns',
  'contentTypes',
  'teams',
  'channels',
  'chats',
  'members',
  'tabs',
  'planner',
  'plans',
  'buckets',
  'tasks',
  'todo',
  'onenote',
  'notebooks',
  'sections',
  'pages',
  'people',
  'photo',
  'mailboxSettings',
  'subscriptions',
  'outlook',
  'masterCategories',
  'inbox',
  'drafts',
  'sentitems',
  'deleteditems',
  'archive',
  'junkemail',
  'sendMail',
  'reply',
  'replyAll',
  'forward',
  'move',
  'copy',
  'send',
  'createReply',
  'createReplyAll',
  'createForward',
  'accept',
  'decline',
  'tentativelyAccept',
  'cancel',
  'getSchedule',
  'findMeetingTimes',
  'createUploadSession',
  'contentStream',
  'invite',
  'permissions',
  'joinedTeams',
  'memberOf',
  'getMemberGroups',
  'extensions',
  'organization',
  'reminderView',
  'workbook',
  'worksheets',
  'tables',
  'range',
  'usedRange',
  'presence',
  'onlineMeetings',
  '$batch',
  '$value',
  '$count',
  '$ref',
]);

// Error codes worth seeing in a log. Anything else is counted, not copied.
const KNOWN_ERROR_CODES = new Set([
  'BadRequest',
  'Unauthorized',
  'Forbidden',
  'NotFound',
  'Conflict',
  'TooManyRequests',
  'ServiceUnavailable',
  'InternalServerError',
  'InvalidAuthenticationToken',
  'InvalidRequest',
  'ResourceNotFound',
  'itemNotFound',
  'invalidRequest',
  'accessDenied',
  'generalException',
  'serviceNotAvailable',
  'activityLimitReached',
  'quotaLimitReached',
  'unauthenticated',
  'notAllowed',
  'notSupported',
  'nameAlreadyExists',
  'invalidRange',
  'malwareDetected',
  'resyncRequired',
  'SearchWithFilter',
  'InefficientFilter',
  'RequestBroker--ParseUri',
  'ErrorAccessDenied',
  'ErrorItemNotFound',
  'ErrorInvalidIdMalformed',
  'ErrorInvalidMailboxItemId',
  'ErrorInvalidRequest',
  'ErrorInvalidUser',
  'ErrorInvalidRecipients',
  'ErrorSendAsDenied',
  'ErrorPropertyValidationFailure',
  'ErrorInvalidPropertyRequest',
  'ErrorMessageSizeExceeded',
  'ErrorQuotaExceeded',
  'ErrorMailboxNotEnabledForRESTAPI',
  'MailboxNotEnabledForRESTAPI',
  'ErrorInvalidOperation',
  'ErrorObjectTypeChanged',
  'ErrorIrresolvableConflict',
  'ErrorInternalServerError',
  'ErrorTimeoutExpired',
  'ErrorServerBusy',
  'ApplicationThrottled',
  'MailboxConcurrency',
  'ErrorInvalidAttachmentId',
  'ErrorAttachmentSizeLimitExceeded',
  'ErrorCalendarMeetingRequestIsOutOfDate',
  'ErrorCalendarIsOrganizer',
  'ErrorCalendarIsNotOrganizer',
  'ErrorOccurrenceCrossingBoundary',
  'ErrorSchemaValidation',
  'ErrorInvalidPropertySet',
  'invalid_grant',
  'invalid_client',
  'invalid_request',
  'invalid_scope',
  'unauthorized_client',
  'interaction_required',
  'consent_required',
  'login_required',
  'access_denied',
  'temporarily_unavailable',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_NETWORK',
  'ERR_SOCKET_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ABORT_ERR',
  'ERR_FR_TOO_MANY_REDIRECTS',
]);

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return `string(${value.length})`;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === 'object') return `object(${Object.keys(value as object).length} keys)`;
  return typeof value;
}

/**
 * `{top: 10, filter: string(42), body: object(3 keys), +2 other}` — only names on the
 * fixed list are shown; every other key is counted. String values are lengths.
 */
export function describeShape(value: unknown): string {
  if (!redactionEnabled()) return stringify(value);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return describeValue(value);
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const shown: string[] = [];
  let other = 0;
  for (const [k, v] of entries) {
    if (KNOWN_PARAM_NAMES.has(k) && shown.length < MAX_LISTED)
      shown.push(`${k}: ${describeValue(v)}`);
    else other += 1;
  }
  if (other > 0) shown.push(`+${other} other`);
  return `{${shown.join(', ')}}`;
}

/** A free-text value: its length, or the text itself when MS365_MCP_REDACT_PII=false. */
export function describeText(value: string): string {
  return redactionEnabled() ? `(${value.length} chars)` : value;
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch (error) {
    return `[unserializable: ${error instanceof Error ? error.name : 'unknown error'}]`;
  }
}

/** Byte length of a value as it would be serialized, or -1 if it cannot be. */
export function serializedSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '');
  } catch {
    return -1;
  }
}

/**
 * A URL or path with every segment that is not a fixed Graph word replaced by {…},
 * the query string dropped, and only `$`-prefixed OData query names listed; others
 * are counted. Never throws.
 */
export function describeUrl(url: string): string {
  if (typeof url !== 'string') return typeof url;
  if (!redactionEnabled()) return url;
  let origin = '';
  let rest = url;
  const schemeEnd = url.indexOf('://');
  if (schemeEnd > 0) {
    const pathStart = url.indexOf('/', schemeEnd + 3);
    origin = pathStart === -1 ? url : url.slice(0, pathStart);
    rest = pathStart === -1 ? '' : url.slice(pathStart);
  }
  const q = rest.indexOf('?');
  const pathPart = q === -1 ? rest : rest.slice(0, q);
  const queryPart = q === -1 ? '' : rest.slice(q + 1);
  const segments = pathPart.split('/').map((s) => {
    if (s === '') return '';
    const bare = s.endsWith(':') ? s.slice(0, -1) : s;
    return KNOWN_PATH_SEGMENTS.has(bare) ? s : '{…}';
  });
  let out = `${/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin) ? origin : origin ? '{origin}' : ''}${segments.join('/')}`;
  if (queryPart) {
    const names: string[] = [];
    let other = 0;
    for (const part of queryPart.split('&')) {
      const name = part.split('=')[0];
      if (!name) continue;
      if (KNOWN_QUERY_NAMES.has(name)) {
        if (!names.includes(name)) names.push(name);
      } else other += 1;
    }
    const list = names.join(', ') + (other ? `${names.length ? ', ' : ''}+${other} other` : '');
    out += ` [query: ${list}]`;
  }
  return out;
}

// OData query options Graph accepts. Any other query name is counted, not shown.
const KNOWN_QUERY_NAMES = new Set([
  '$select',
  '$filter',
  '$search',
  '$top',
  '$skip',
  '$skiptoken',
  '$orderby',
  '$count',
  '$expand',
  '$format',
  '$deltatoken',
  '$ref',
  '$value',
  '$batch',
  '$metadata',
]);

const KNOWN_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'AbortError',
  'TimeoutError',
  'GraphApiError',
  'OAuthUpstreamError',
  'FetchError',
  'AggregateError',
  'DOMException',
  'TicketStoreFullError',
  'ClientAuthError',
  'ServerError',
  'InteractionRequiredAuthError',
  'AuthError',
  'BrowserAuthError',
]);

/**
 * `GraphApiError status=400 code=BadRequest` — the message is left out: a Graph
 * error echoes the request. The name is shown only if it is a known class, the
 * status only if it is an HTTP status, the code only if it is a short token.
 * With MS365_MCP_REDACT_PII=false the real name and code and the message are shown.
 */
export function describeError(error: unknown): string {
  return errorText(error, !redactionEnabled());
}

/** describeError without the opt-out, for text that leaves the logs (the /health self-test). */
export function summarizeError(error: unknown): string {
  return errorText(error, false);
}

function errorText(error: unknown, full: boolean): string {
  if (!(error instanceof Error)) return full ? stringify(error) : `non-error(${typeof error})`;
  const e = error as Error & {
    code?: unknown;
    status?: unknown;
    httpStatus?: unknown;
    graphErrorCode?: unknown;
    errorCode?: unknown;
  };
  const parts = [full || KNOWN_ERROR_NAMES.has(e.name) ? e.name || 'Error' : 'Error'];
  const status = [e.httpStatus, e.status].find(
    (s) => Number.isInteger(s) && (s as number) >= 100 && (s as number) <= 599
  );
  if (status !== undefined) parts.push(`status=${status}`);
  const code = [e.graphErrorCode, e.code, e.errorCode].find((c) => c !== undefined && c !== null);
  if (typeof code === 'number' && Number.isInteger(code)) parts.push(`code=${code}`);
  else if (typeof code === 'string') {
    parts.push(
      full || KNOWN_ERROR_CODES.has(code) ? `code=${code}` : `code=unlisted(${code.length})`
    );
  }
  const summary = parts.join(' ');
  return full && e.message ? `${summary}: ${e.message}` : summary;
}

/**
 * Stack frames only, taken from the part of the stack that follows the message.
 * V8 writes `Name: message` first, then one `at …` line per frame, so everything
 * up to and including the message text is discarded before frames are read; a
 * message laid out like a frame therefore never passes. Each kept line must
 * still look like `at fn (file:line:col)` or `at file:line:col`.
 */
const FRAME =
  /^at (?:[\w$.<>[\] ]+ \()?(?:node:[\w/]+|file:\/\/\S+|[A-Za-z]:\\\S+|\/\S+):\d+:\d+\)?$/;
export function describeStack(error: unknown): string[] {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return [];
  let tail = error.stack;
  const message = typeof error.message === 'string' ? error.message : '';
  if (message.length > 0) {
    const at = tail.indexOf(message);
    if (at === -1) return []; // a stack that does not carry the message is not V8's; keep nothing
    tail = tail.slice(at + message.length);
  } else {
    const nl = tail.indexOf('\n');
    tail = nl === -1 ? '' : tail.slice(nl);
  }
  return tail
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => FRAME.test(l))
    .slice(0, 20);
}

import logger from './logger.js';
import { describeError, describeShape, describeUrl } from './lib/log-safe.js';
import AuthManager from './auth.js';
import { encode as toonEncode } from '@toon-format/toon';
import type { AppSecrets } from './secrets.js';
import { getGraphBaseUrl } from './cloud-config.js';
import { getRequestTokens } from './request-context.js';
import {
  fetchStreamingBody,
  fetchWithResilience,
  getSharedBreaker,
  loadResilienceConfig,
} from './lib/graph-resilience.js';
import { applyBatchContentType } from './lib/batch-content-type.js';
import { applyMessageSignoffToRequest } from './lib/message-signoff.js';
import { TRANSPORT_OK_MESSAGE } from './lib/select-projection.js';
import { open, stat, unlink } from 'fs/promises';
import { pipeline } from 'stream/promises';

// Strict UTF-8: throws on any invalid sequence instead of substituting U+FFFD, and
// keeps a leading byte-order mark so text round-trips byte for byte. The default
// response.text() does neither, which is how a non-UTF-8 body turns into garbage.
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Returns true if the given HTTP Content-Type header indicates a binary
 * payload that must not be decoded as UTF-8 text. Graph returns binary for
 * endpoints like /me/photo/$value, /chats/.../hostedContents/{id}/$value, and
 * /drives/.../items/{id}/content, among others.
 */
export function isBinaryContentType(contentType: string): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase().split(';')[0].trim();
  if (!lower) return false;
  if (
    lower.startsWith('image/') ||
    lower.startsWith('video/') ||
    lower.startsWith('audio/') ||
    lower.startsWith('font/')
  ) {
    return true;
  }
  if (lower === 'application/octet-stream' || lower === 'application/pdf') {
    return true;
  }
  if (lower.startsWith('application/zip') || lower.startsWith('application/x-zip')) {
    return true;
  }
  // Office document MIME types and other vendor-specific binary formats.
  if (lower.startsWith('application/vnd.') || lower.startsWith('application/x-')) {
    // Be conservative: exclude MIME types that use the structured-syntax suffix
    // to declare a text serialization (e.g. application/vnd.api+json).
    if (lower.endsWith('+json') || lower.endsWith('+xml') || lower.endsWith('+text')) {
      return false;
    }
    return true;
  }
  return false;
}

interface GraphRequestOptions {
  headers?: Record<string, string>;
  method?: string;
  // An async iterable is streamed out as it is read, and never retried.
  body?: string | Buffer | Uint8Array | AsyncIterable<Uint8Array>;
  // Retry only 429: for a PUT that must not run twice, such as one that renames on conflict.
  retryThrottledOnly?: boolean;
  rawResponse?: boolean;
  includeHeaders?: boolean;
  excludeResponse?: boolean;
  accessToken?: string;
  // Graph API version segment for the request path. Defaults to 'v1.0'; endpoints
  // declaring "apiVersion": "beta" in endpoints.json route to the /beta surface.
  apiVersion?: string;
  // Pin this response to JSON regardless of the configured format, so the
  // fetchAllPages merge can JSON.parse each page before re-encoding (#560).
  forceJsonOutput?: boolean;
  // Treat the body as bytes whatever Content-Type Graph reports, so callers whose
  // contract is "return the bytes" (download-bytes) never go through the lossy
  // response.text() path. Without this, only types on the isBinaryContentType
  // allowlist are read raw; application/msword, application/rtf, message/rfc822
  // and any other unlisted type come back as UTF-8 text with every invalid byte
  // sequence replaced by U+FFFD, and the file cannot be rebuilt.
  forceBinary?: boolean;
  // Stop reading the body past this many bytes and fail with an error naming the limit.
  maxBytes?: number;
  // Answer a binary body as a short JSON text block (name, contentType, size) plus an MCP
  // EmbeddedResource with BlobResourceContents, instead of base64 JSON in text.
  blobOutput?: { fileName?: string };
  // Retry once with another Accept header when Graph answers 403 with this code
  // anywhere in its innerError chain — e.g. transcript content asks for the unattributed format
  // when the tenant disables speaker attribution (SpeakerAttributionNotAllowed).
  acceptFallback?: AcceptFallback;

  [key: string]: unknown;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

/** The /contentStream twin of a drive item's /content path, or undefined for any other path. */
function driveContentStreamPath(endpoint: string): string | undefined {
  const [path, query] = endpoint.split(/\?(.*)/s);
  const isDriveContent =
    path.endsWith(':/content') ||
    /\/(?:driveItem|root|children\/[^/]+|items\/[^/]+(?:\/versions\/[^/]+)?)\/content$/.test(path);
  return isDriveContent ? `${path}Stream${query ? `?${query}` : ''}` : undefined;
}

export interface AcceptFallback {
  innerErrorCode: string;
  accept: string;
}

type GraphErrorNode = { code?: unknown; innerError?: GraphErrorNode; innererror?: GraphErrorNode };

/**
 * The innerError codes of a Graph error body, outermost first (Graph nests them,
 * more specific codes deeper). The generic top-level error.code is left out. Empty
 * when the body is not a Graph error. Graph documents branching on these codes,
 * never on the message text.
 */
export function graphInnerErrorCodes(errorText: string): string[] {
  let error: GraphErrorNode | undefined;
  try {
    error = (JSON.parse(errorText) as { error?: GraphErrorNode } | null)?.error;
  } catch {
    return [];
  }
  const codes: string[] = [];
  let node = error?.innerError ?? error?.innererror;
  while (node && typeof node === 'object') {
    if (typeof node.code === 'string') codes.push(node.code);
    node = node.innerError ?? node.innererror;
  }
  return codes;
}

interface ContentItem {
  type: 'text';
  text: string;

  [key: string]: unknown;
}

interface McpResponse {
  content: ContentItem[];
  _meta?: Record<string, unknown>;
  isError?: boolean;

  [key: string]: unknown;
}

interface GraphResponseMetadata {
  http_status: number;
  error_code?: string;
  graph_batch_subrequest_count?: number;
  graph_batch_http_status_counts?: Record<string, number>;
  graph_batch_error_code_counts?: Record<string, number>;
  result_count?: number;
  result_has_more?: boolean;
  response_bytes?: number;
}

interface GraphRequestResult {
  data: unknown;
  metadata: GraphResponseMetadata;
}

export interface GraphDownloadResult {
  contentType: string;
  contentLength: number;
  httpStatus: number;
}

export class GraphApiError extends Error {
  readonly httpStatus: number;
  readonly graphErrorCode?: string;

  constructor(message: string, httpStatus: number, graphErrorCode?: string) {
    super(message);
    this.name = 'GraphApiError';
    this.httpStatus = httpStatus;
    this.graphErrorCode = graphErrorCode;
  }
}

function extractGraphErrorCode(errorText: string): string | undefined {
  try {
    const body = JSON.parse(errorText) as { error?: { code?: unknown }; code?: unknown };
    const code = body.error?.code ?? body.code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

function definedMetadata(metadata: Partial<GraphResponseMetadata>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(metadata).filter(([, value]) => value !== undefined)
  ) as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function incrementCount(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function extractGraphErrorCodeFromBody(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const error = body.error;
  const code = isRecord(error) ? error.code : body.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Volume metadata for the audit trail, derived from the already-parsed response.
 *
 * Sits beside extractBatchMetadata for the same reason: the object is in hand
 * here, so this costs nothing and is independent of the output format the caller
 * eventually serialises to.
 *
 * result_has_more is emitted explicitly when the payload is a collection, so a
 * consumer can tell "complete result" from "not a collection" rather than having
 * both appear as the same absence.
 *
 * Counts the top-level `value` array only. Nested collections under-report:
 * Microsoft Search returns `value: [{ hitsContainers: [{ hits: [...] }] }]`, so
 * 500 hits appear as result_count 1, and the semantic `retrieval` tool has no
 * top-level `value` at all. Do not threshold on result_count for search tools.
 */
function extractPayloadMetadata(data: unknown): Partial<GraphResponseMetadata> {
  if (!isRecord(data) || !Array.isArray(data.value)) return {};
  return {
    result_count: data.value.length,
    result_has_more: typeof data['@odata.nextLink'] === 'string',
  };
}

const KEPT_ODATA_ANNOTATIONS = new Set(['nextLink', 'deltaLink', 'count']);

// The OData annotations taken out of a response: all but the paging links and the count,
// at any level. A nested collection keeps its own nextLink, and each list item read with
// $expand=fields loses its fields@odata.context (#893).
function isStrippedODataKey(key: string): boolean {
  const at = key.lastIndexOf('@odata.');
  return at !== -1 && !KEPT_ODATA_ANNOTATIONS.has(key.slice(at + '@odata.'.length));
}

function extractBatchMetadata(data: unknown): Partial<GraphResponseMetadata> {
  if (!isRecord(data) || !Array.isArray(data.responses)) return {};

  const httpStatusCounts: Record<string, number> = {};
  const errorCodeCounts: Record<string, number> = {};

  for (const item of data.responses) {
    if (!isRecord(item)) continue;
    const status = item.status;
    if (typeof status !== 'number' || !Number.isInteger(status)) continue;

    incrementCount(httpStatusCounts, String(status));

    if (status >= 400) {
      const errorCode = extractGraphErrorCodeFromBody(item.body);
      if (errorCode) {
        incrementCount(errorCodeCounts, errorCode);
      }
    }
  }

  return {
    graph_batch_subrequest_count: data.responses.length,
    ...(Object.keys(httpStatusCounts).length > 0
      ? { graph_batch_http_status_counts: httpStatusCounts }
      : {}),
    ...(Object.keys(errorCodeCounts).length > 0
      ? { graph_batch_error_code_counts: errorCodeCounts }
      : {}),
  };
}

/** Default cap for a blob download: base64 and framing of 5 MiB stay under an 8 MiB transport. */
export const DEFAULT_BLOB_MAX_BYTES = 5 * 1024 * 1024;

/** Whether file tools answer a blob resource (MS365_MCP_BLOB_OUTPUT=1|true). */
export function isBlobOutputEnabled(): boolean {
  return /^(1|true)$/i.test(process.env.MS365_MCP_BLOB_OUTPUT ?? '');
}

/** Byte cap for blob downloads (MS365_MCP_BLOB_MAX_BYTES, default 5 MiB). */
export function getBlobMaxBytes(): number {
  const n = Number(process.env.MS365_MCP_BLOB_MAX_BYTES);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_BLOB_MAX_BYTES;
}

/**
 * Read a response body as bytes. With a cap it stops reading as soon as the cap is passed,
 * so an oversized file is never held in memory.
 */
async function readBody(response: Response, maxBytes?: number): Promise<Buffer> {
  if (maxBytes === undefined) return Buffer.from(await response.arrayBuffer());
  const tooLarge = () =>
    new Error(`The file is larger than the download limit of ${maxBytes} bytes.`);
  const declared = Number(response.headers?.get?.('content-length'));
  if (declared > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** The binary envelope of makeRequestWithMetadata as a text block plus a blob resource. */
function toBlobResponse(data: unknown, blob: { fileName?: string }): McpResponse | undefined {
  const d = data as { contentBytes?: unknown; contentType?: string } | null;
  if (!d || typeof d.contentBytes !== 'string') return undefined;
  const mimeType = d.contentType?.split(';')[0].trim() || 'application/octet-stream';
  const name =
    blob.fileName?.split('/').join('_').split(String.fromCharCode(92)).join('_') || 'download';
  const size = Buffer.byteLength(d.contentBytes, 'base64');
  return {
    content: [
      { type: 'text', text: JSON.stringify({ name, contentType: mimeType, size }) },
      // shortcut: ContentItem is text-only; this is the one non-text item, passed through as is.
      {
        type: 'resource',
        resource: {
          uri: `file:///${encodeURIComponent(name)}`,
          mimeType,
          blob: d.contentBytes,
        },
      } as unknown as ContentItem,
    ],
  };
}

class GraphClient {
  private authManager: AuthManager;
  private secrets: AppSecrets;
  private readonly outputFormat: 'json' | 'toon' = 'json';
  private readonly orgMode: boolean;

  constructor(
    authManager: AuthManager,
    secrets: AppSecrets,
    outputFormat: 'json' | 'toon' = 'json',
    options: { orgMode?: boolean } = {}
  ) {
    this.authManager = authManager;
    this.secrets = secrets;
    this.outputFormat = outputFormat;
    this.orgMode = Boolean(options.orgMode);
  }

  /** False under --toon, where a result's text block cannot be parsed back as JSON. */
  get outputsJson(): boolean {
    return this.outputFormat === 'json';
  }

  async makeRequest(endpoint: string, options: GraphRequestOptions = {}): Promise<unknown> {
    return (await this.makeRequestWithMetadata(endpoint, options)).data;
  }

  private async makeRequestWithMetadata(
    endpoint: string,
    options: GraphRequestOptions = {}
  ): Promise<GraphRequestResult> {
    const contextTokens = getRequestTokens();
    const accessToken =
      options.accessToken ?? contextTokens?.accessToken ?? (await this.authManager.getToken());

    if (!accessToken) {
      throw new Error('No access token available');
    }

    try {
      let response = await this.performRequest(endpoint, accessToken, options);

      if (response.status === 403 && options.acceptFallback) {
        response = await this.retryWithAcceptFallback(
          endpoint,
          accessToken,
          options,
          options.acceptFallback,
          response
        );
      }

      if (!response.ok) {
        throw await this.createGraphApiError(response);
      }

      const contentTypeHeader = response.headers?.get?.('content-type') || '';
      const isBinaryResponse =
        options.forceBinary === true || isBinaryContentType(contentTypeHeader);
      let metadata: GraphResponseMetadata = { http_status: response.status };

      let result: any;

      // Every body is read as bytes first. A body is handed on as text only if the
      // caller did not ask for bytes, the Content-Type is not on the binary
      // allowlist, AND it decodes as strict UTF-8. Anything else is returned as
      // base64. This is the invariant: the client never returns lossy text — a
      // Content-Type we failed to list (application/msword, application/rtf,
      // message/rfc822) or a text/* body in another encoding can no longer come
      // back with its bytes replaced by U+FFFD.
      const buffer = await readBody(response, options.maxBytes);
      // Bytes actually transferred, before base64 inflates them ~1.37x.
      metadata = { ...metadata, response_bytes: buffer.byteLength };

      let text: string | undefined;
      if (!isBinaryResponse) {
        try {
          text = UTF8_STRICT.decode(buffer);
        } catch {
          text = undefined; // not UTF-8: fall through to bytes
        }
      }

      if (text === undefined) {
        result = {
          message: TRANSPORT_OK_MESSAGE,
          contentType: contentTypeHeader,
          encoding: 'base64',
          contentLength: buffer.byteLength,
          contentBytes: buffer.toString('base64'),
        };
      } else if (text === '') {
        result = { message: TRANSPORT_OK_MESSAGE };
      } else if (options.rawResponse) {
        // download-bytes on /content wants the body verbatim. A JSON body
        // would otherwise round-trip through JSON.parse -> JSON.stringify,
        // which is lossy (whitespace, trailing newline, key order, number
        // formatting). Return the raw text instead. (issue #546)
        result = { message: TRANSPORT_OK_MESSAGE, rawResponse: text };
      } else {
        try {
          // A UTF-8 BOM is kept in rawResponse for byte fidelity but is not JSON.
          result = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
        } catch {
          result = { message: TRANSPORT_OK_MESSAGE, rawResponse: text };
        }
      }

      if (endpoint === '/$batch') {
        metadata = { ...metadata, ...extractBatchMetadata(result) };
      }
      metadata = { ...metadata, ...extractPayloadMetadata(result) };

      // If includeHeaders is requested, add response headers to the result
      if (options.includeHeaders) {
        const etag = response.headers.get('ETag') || response.headers.get('etag');

        // Simple approach: just add ETag to the result if it's an object
        if (result && typeof result === 'object' && !Array.isArray(result)) {
          return {
            data: {
              ...result,
              _etag: etag || 'no-etag-found',
            },
            metadata,
          };
        }
      }

      return { data: result, metadata };
    } catch (error) {
      logger.error(`Microsoft Graph API request failed: ${describeError(error)}`);
      throw error;
    }
  }

  /**
   * Stream Graph byte content straight to a file, without holding the whole
   * payload in memory. download-bytes-to-file uses this for big mail attachments
   * and meeting recordings, where makeRequest's base64 buffering would blow up
   * memory or hit V8's max string length. Creates the file with wx + 0o600 (never
   * overwrites) and removes a partial file if the transfer fails.
   */
  /**
   * Fetch Graph binary content and hand back the undrained response stream.
   *
   * Same auth, same resilience and the same error mapping as `downloadToFile`,
   * which is the reason this exists rather than the attachment route calling
   * `fetch` for itself: token acquisition, the OBO/bearer context tokens, retry
   * and the 403-scope special case are all in `performRequest`, which is
   * private. Splitting them would give the route a second, quietly divergent
   * copy of the auth path.
   *
   * The caller owns the body from here and MUST consume or cancel it -- an
   * abandoned stream holds a socket open until the agent times out.
   */
  async downloadStream(
    endpoint: string,
    options: Pick<GraphRequestOptions, 'accessToken' | 'apiVersion'> = {}
  ): Promise<{
    body: NonNullable<Response['body']>;
    contentType: string;
    contentLength: number | null;
    contentDisposition: string | null;
  }> {
    const contextTokens = getRequestTokens();
    const accessToken =
      options.accessToken ?? contextTokens?.accessToken ?? (await this.authManager.getToken());
    if (!accessToken) {
      throw new Error('No access token available');
    }

    const response = await this.performRequest(endpoint, accessToken, options);
    if (response.status === 403) {
      const errorText = await response.text();
      if (errorText.includes('scope') || errorText.includes('permission')) {
        throw new Error(
          `Microsoft Graph API scope error: ${response.status} ${response.statusText} - ${errorText}. ${this.scopeErrorHint()}`
        );
      }
      throw new Error(
        `Microsoft Graph API error: ${response.status} ${response.statusText} - ${errorText}`
      );
    }
    if (!response.ok) {
      throw new Error(
        `Microsoft Graph API error: ${response.status} ${response.statusText} - ${await response.text()}`
      );
    }
    if (!response.body) {
      throw new Error('Microsoft Graph returned an empty response body');
    }

    // Absent is null, and `Number(null)` is 0, which `Number.isFinite` accepts -- so
    // reading this with Number() alone reports a length of zero for a response that has
    // one and simply did not declare it, and the route then sends `content-length: 0`
    // ahead of a body it goes on to stream. Only an actual digit string is a length.
    const rawLength = response.headers.get('content-length');
    // fetch requests gzip by default and undici decodes the body, but leaves the header at
    // the *compressed* size. Forwarding that caps the response short of the bytes actually
    // being streamed, and the peer sees a 200 with a truncated file and no error anywhere,
    // so a declared length is only usable when the body was not decoded on the way in.
    const decoded = response.headers.get('content-encoding') !== null;
    const declaredLength = !decoded && rawLength !== null && /^\d+$/.test(rawLength.trim());
    return {
      body: response.body,
      contentType: response.headers.get('content-type') || 'application/octet-stream',
      contentLength: declaredLength ? Number(rawLength) : null,
      contentDisposition: response.headers.get('content-disposition'),
    };
  }

  async downloadToFile(
    endpoint: string,
    destinationPath: string,
    options: Pick<GraphRequestOptions, 'accessToken' | 'apiVersion' | 'headers'> = {}
  ): Promise<GraphDownloadResult> {
    const fileHandle = await open(destinationPath, 'wx', 0o600);
    let completed = false;

    try {
      const contextTokens = getRequestTokens();
      const accessToken =
        options.accessToken ?? contextTokens?.accessToken ?? (await this.authManager.getToken());
      if (!accessToken) {
        throw new Error('No access token available');
      }

      const response = await this.performRequest(endpoint, accessToken, options);
      if (response.status === 403) {
        throw await this.createGraphApiError(response);
      }
      if (!response.ok) {
        throw await this.createGraphApiError(response);
      }
      if (!response.body) {
        throw new Error('Microsoft Graph returned an empty response body');
      }

      await pipeline(response.body, fileHandle.createWriteStream());
      // Bytes are on disk now - a stat() hiccup past here must not delete them
      // (that also blocks a retry, since we never overwrite).
      completed = true;

      let contentLength: number;
      try {
        contentLength = (await stat(destinationPath)).size;
      } catch {
        const header = Number(response.headers.get('content-length'));
        contentLength = Number.isFinite(header) ? header : 0;
      }

      return {
        contentType: response.headers.get('content-type') || 'application/octet-stream',
        contentLength,
        httpStatus: response.status,
      };
    } catch (error) {
      logger.error(`Microsoft Graph file download failed: ${describeError(error)}`);
      throw error;
    } finally {
      await fileHandle.close().catch(() => undefined);
      if (!completed) {
        await unlink(destinationPath).catch(() => undefined);
      }
    }
  }

  private scopeErrorHint(): string {
    // --org-mode is already on in app mode: what is missing is a grant on the app itself
    if (this.authManager.isAppMode?.()) {
      return 'Grant one of these as an application permission to your app registration (with admin consent), or for mail and calendars through Exchange RBAC for Applications.';
    }
    // Already in org mode: restarting with --org-mode would change nothing (#781)
    if (this.orgMode) {
      return 'The access token does not carry a scope this request needs. Make sure the app registration has the permission and sign in again to consent to it.';
    }
    return 'This tool requires organization mode. Please restart with --org-mode flag.';
  }

  private async createGraphApiError(response: Response): Promise<GraphApiError> {
    return this.buildGraphApiError(response, await response.text());
  }

  // `note` names a retry in the message, so a failed fallback is not mistaken for the first call.
  private buildGraphApiError(response: Response, errorText: string, note = ''): GraphApiError {
    const graphErrorCode = extractGraphErrorCode(errorText);
    const isPermissionOrScopeError =
      errorText.includes('scope') || errorText.includes('permission');

    if (response.status === 403 && isPermissionOrScopeError) {
      return new GraphApiError(
        `Microsoft Graph API scope error: ${response.status} ${response.statusText}${note} - ${errorText}. ${this.scopeErrorHint()}`,
        response.status,
        graphErrorCode
      );
    }

    return new GraphApiError(
      `Microsoft Graph API error: ${response.status} ${response.statusText}${note} - ${errorText}`,
      response.status,
      graphErrorCode
    );
  }

  // On a 403 whose innerError chain carries the endpoint's fallback code, retry once with
  // the fallback Accept. Returns the retry's response when it succeeds; throws otherwise.
  private async retryWithAcceptFallback(
    endpoint: string,
    accessToken: string,
    options: GraphRequestOptions,
    fallback: AcceptFallback,
    response: Response
  ): Promise<Response> {
    const errorText = await response.text();
    if (
      !graphInnerErrorCodes(errorText).includes(fallback.innerErrorCode) ||
      options.headers?.['Accept']?.toLowerCase() === fallback.accept.toLowerCase()
    ) {
      throw this.buildGraphApiError(response, errorText);
    }

    logger.info(
      `Graph refused the requested representation (${fallback.innerErrorCode}); retrying once with Accept: ${fallback.accept}`
    );
    const retry = await this.performRequest(endpoint, accessToken, {
      ...options,
      headers: { ...options.headers, Accept: fallback.accept },
    });
    if (!retry.ok) {
      throw this.buildGraphApiError(
        retry,
        await retry.text(),
        ` (after retrying with Accept: ${fallback.accept} on ${fallback.innerErrorCode})`
      );
    }
    return retry;
  }

  private async performRequest(
    endpoint: string,
    accessToken: string,
    options: GraphRequestOptions
  ): Promise<Response> {
    const apiVersion = options.apiVersion || 'v1.0';
    const url = `${getGraphBaseUrl(this.secrets.cloudType)}/${apiVersion}${endpoint}`;

    logger.info(`[GRAPH CLIENT] Request ${options.method || 'GET'} ${describeUrl(url)}`);

    const method = options.method || 'GET';
    // Signoff gate sits at the outbound chokepoint, keyed on method + path, so
    // every route to a message write - tool aliases, PATCH edits and $batch
    // sub-requests alike - passes through it.
    // A streamed body is file bytes, never a message.
    const stream = isAsyncIterable(options.body) ? options.body : undefined;
    const signedBody = stream
      ? undefined
      : applyMessageSignoffToRequest(method, endpoint, options.body as string | Buffer | undefined);
    // Graph 400s the whole batch when a write sub-request carries a body with
    // no Content-Type, so fill it in rather than making every caller remember
    // it (#677). After the gate, which has to judge the caller's own payload.
    const body = applyBatchContentType(method, endpoint, signedBody);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...options.headers,
    };

    const config = {
      ...loadResilienceConfig(),
      retryThrottledOnly: options.retryThrottledOnly,
    };
    const response = stream
      ? await fetchStreamingBody(url, { method, headers }, stream, config, getSharedBreaker())
      : await fetchWithResilience(
          url,
          {
            method,
            headers,
            // Node's fetch accepts Buffer/Uint8Array; TS BodyInit doesn't.
            body: body as unknown as string,
          },
          config,
          getSharedBreaker()
        );

    if (method === 'GET' && response.status === 401 && response.redirected) {
      const contentStream = driveContentStreamPath(endpoint);
      if (contentStream) {
        return this.retryWithContentStream(contentStream, accessToken, options, response);
      }
    }

    const context = getRequestTokens();
    if (context?.accessToken === accessToken) {
      if (response.ok) {
        context.graphAccepted = true;
      } else if (
        response.status === 401 &&
        extractGraphErrorCode(await response.clone().text()) === 'InvalidAuthenticationToken'
      ) {
        context.tokenRejected = true;
      }
    }

    return response;
  }

  /**
   * A drive item's /content redirects to a SharePoint URL that used to carry its own token.
   * Microsoft is retiring those tokens (April 2027, and a tenant can turn them off already);
   * without one SharePoint answers 401, whatever Graph token we hold (#924). /contentStream
   * returns the same bytes from Graph itself. It is only the fallback because Learn documents
   * it for beta alone, and it has no older versions and no ?format= conversion.
   */
  private async retryWithContentStream(
    endpoint: string,
    accessToken: string,
    options: GraphRequestOptions,
    refused: Response
  ): Promise<Response> {
    await refused.body?.cancel().catch(() => undefined);
    logger.info('SharePoint refused the redirected download (401); retrying with /contentStream');
    const retry = await this.performRequest(endpoint, accessToken, options);
    if (retry.status !== 400 && retry.status !== 404) return retry;
    throw new GraphApiError(
      `SharePoint refused the download (401): this tenant no longer issues pre-authenticated download URLs, and Graph's /contentStream cannot serve this request either (HTTP ${retry.status} - ${await retry.text()}). Older file versions and ?format= conversions have no such stream; download the current file without format instead. Signing in again will not help.`,
      401
    );
  }

  private serializeData(data: unknown, outputFormat: 'json' | 'toon', pretty = false): string {
    if (outputFormat === 'toon') {
      try {
        return toonEncode(data);
      } catch (error) {
        logger.warn(`Failed to encode as TOON, falling back to JSON: ${error}`);
        return JSON.stringify(data, null, pretty ? 2 : undefined);
      }
    }
    return JSON.stringify(data, null, pretty ? 2 : undefined);
  }

  /**
   * Encode a value in the configured format (json/toon). The fetchAllPages merge
   * uses this to encode the combined result once, after parsing pages as JSON (#560).
   * Compact by default like JSON.stringify, so JSON-mode output is byte-identical.
   */
  serialize(data: unknown, pretty = false): string {
    return this.serializeData(data, this.outputFormat, pretty);
  }

  async graphRequest(endpoint: string, options: GraphRequestOptions = {}): Promise<McpResponse> {
    try {
      // Endpoint without its query string; options by shape only (no body text). The
      // per-request token is left out and marked, as before (#601).
      const { accessToken: _redacted, ...safeOptions } = options;
      logger.info(
        `Calling ${describeUrl(endpoint)} [${options.method || 'GET'}] with options: ${describeShape(safeOptions)}${_redacted ? ' [accessToken=REDACTED]' : ''}`
      );

      // Use new OAuth-aware request method
      const { data, metadata } = await this.makeRequestWithMetadata(endpoint, options);

      // forceJsonOutput keeps this body JSON so the fetchAllPages merge can parse
      // it; otherwise --toon would make the merge's JSON.parse throw (#560).
      const outputFormat = options.forceJsonOutput ? 'json' : this.outputFormat;

      const blobResponse =
        options.blobOutput && !options.excludeResponse
          ? toBlobResponse(data, options.blobOutput)
          : undefined;
      return this.withResponseMetadata(
        blobResponse ??
          this.formatJsonResponse(data, options.rawResponse, options.excludeResponse, outputFormat),
        metadata
      );
    } catch (error) {
      logger.error(`Error in Graph API request: ${describeError(error)}`);
      const metadata =
        error instanceof GraphApiError
          ? definedMetadata({
              http_status: error.httpStatus,
              error_code: error.graphErrorCode,
            })
          : undefined;
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: (error as Error).message }) }],
        isError: true,
        ...(metadata && Object.keys(metadata).length > 0 ? { _meta: metadata } : {}),
      };
    }
  }

  private withResponseMetadata(
    response: McpResponse,
    metadata: Partial<GraphResponseMetadata>
  ): McpResponse {
    const cleanMetadata = definedMetadata(metadata);
    if (Object.keys(cleanMetadata).length === 0) return response;

    return {
      ...response,
      _meta: {
        ...response._meta,
        ...cleanMetadata,
      },
    };
  }

  formatJsonResponse(
    data: unknown,
    rawResponse = false,
    excludeResponse = false,
    outputFormat: 'json' | 'toon' = this.outputFormat
  ): McpResponse {
    // If excludeResponse is true, only return success indication
    if (excludeResponse) {
      return {
        content: [{ type: 'text', text: this.serializeData({ success: true }, outputFormat) }],
      };
    }

    // Handle the case where data includes headers metadata
    if (data && typeof data === 'object' && '_headers' in data) {
      const responseData = data as {
        data: unknown;
        _headers: Record<string, string>;
        _etag?: string;
      };

      const meta: Record<string, unknown> = {};
      if (responseData._etag) {
        meta.etag = responseData._etag;
      }
      if (responseData._headers) {
        meta.headers = responseData._headers;
      }

      if (rawResponse) {
        return {
          content: [{ type: 'text', text: this.serializeData(responseData.data, outputFormat) }],
          _meta: meta,
        };
      }

      if (responseData.data === null || responseData.data === undefined) {
        return {
          content: [{ type: 'text', text: this.serializeData({ success: true }, outputFormat) }],
          _meta: meta,
        };
      }

      // Remove OData properties
      const removeODataProps = (obj: Record<string, unknown>): void => {
        if (typeof obj === 'object' && obj !== null) {
          Object.keys(obj).forEach((key) => {
            if (isStrippedODataKey(key)) {
              delete obj[key];
            } else if (typeof obj[key] === 'object') {
              removeODataProps(obj[key] as Record<string, unknown>);
            }
          });
        }
      };

      removeODataProps(responseData.data as Record<string, unknown>);

      return {
        content: [{ type: 'text', text: this.serializeData(responseData.data, outputFormat) }],
        _meta: meta,
      };
    }

    // Original handling for backward compatibility
    if (rawResponse) {
      return {
        content: [{ type: 'text', text: this.serializeData(data, outputFormat) }],
      };
    }

    if (data === null || data === undefined) {
      return {
        content: [{ type: 'text', text: this.serializeData({ success: true }, outputFormat) }],
      };
    }

    // Remove OData properties
    const removeODataProps = (obj: Record<string, unknown>): void => {
      if (typeof obj === 'object' && obj !== null) {
        Object.keys(obj).forEach((key) => {
          if (isStrippedODataKey(key)) {
            delete obj[key];
          } else if (typeof obj[key] === 'object') {
            removeODataProps(obj[key] as Record<string, unknown>);
          }
        });
      }
    };

    removeODataProps(data as Record<string, unknown>);

    return {
      content: [{ type: 'text', text: this.serializeData(data, outputFormat) }],
    };
  }
}

export default GraphClient;

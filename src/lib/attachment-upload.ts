import type GraphClient from '../graph-client.js';
import type { DriveConflictBehavior } from './attachment-tickets.js';

/** Graph attaches up to 150 MB to a message or event. */
export const MAX_UPLOAD_BYTES = 150 * 1024 * 1024;
/** Below this Graph takes the bytes inline as base64 contentBytes; at or above it needs an upload session. */
const INLINE_UPLOAD_LIMIT = 3 * 1024 * 1024;
/** Upload-session chunk: a multiple of 320 KiB, as Graph requires. */
const UPLOAD_CHUNK_BYTES = 320 * 1024 * 12;

interface UploadSessionResponse {
  uploadUrl?: string;
}

export interface AttachmentUpload {
  /** The `/attachments` collection of a draft message or an event. */
  target: string;
  name: string;
  contentType: string;
  /** Exact byte length of the source; a source that is longer or shorter fails the upload. */
  size: number;
  /**
   * Makes the attachment inline under this Content-ID, so the HTML body can show
   * it with <img src="cid:...">, e.g. a picture in an email signature.
   */
  contentId?: string;
  accessToken?: string;
}

/** Graph refused the upload because the folder already has a file with that name. */
export class DriveNameConflictError extends Error {}

async function putChunk(
  uploadUrl: string,
  chunk: Buffer,
  start: number,
  total: number
): Promise<Response> {
  const end = start + chunk.length - 1;
  const response = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(chunk.length),
      'Content-Range': `bytes ${start}-${end}/${total}`,
    },
    // A standalone ArrayBuffer: fetch's body typing wants a BufferSource, and a
    // Buffer view over a pooled slab is neither the right type nor the right bytes.
    body: chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer,
  });
  if (![200, 201, 202].includes(response.status)) {
    throw new Error(`Upload session chunk ${start}-${end} answered HTTP ${response.status}`);
  }
  return response;
}

/**
 * Stream `source` to a Graph upload session in fixed chunks, so no more than one
 * chunk is held in memory. Returns the response to the last chunk.
 */
async function streamToSession(
  uploadUrl: string,
  size: number,
  source: AsyncIterable<Buffer>
): Promise<Response | undefined> {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let offset = 0;
  let last: Response | undefined;
  for await (const piece of source) {
    pending.push(piece);
    pendingBytes += piece.length;
    if (offset + pendingBytes > size) {
      throw new Error(`Source is longer than the declared ${size} bytes`);
    }
    while (pendingBytes >= UPLOAD_CHUNK_BYTES) {
      const joined = Buffer.concat(pending);
      const chunk = joined.subarray(0, UPLOAD_CHUNK_BYTES);
      last = await putChunk(uploadUrl, chunk, offset, size);
      offset += chunk.length;
      const rest = joined.subarray(UPLOAD_CHUNK_BYTES);
      pending = rest.length ? [Buffer.from(rest)] : [];
      pendingBytes = rest.length;
    }
  }
  if (pendingBytes > 0) {
    last = await putChunk(uploadUrl, Buffer.concat(pending), offset, size);
    offset += pendingBytes;
  }
  if (offset !== size) throw new Error(`Source ended before the declared ${size} bytes`);
  return last;
}

/**
 * Attach the bytes of `source` to `upload.target`. Small files are POSTed
 * inline; larger ones stream through a Graph upload session in fixed chunks, so
 * no more than one chunk of a large file is held in memory. Only the inline
 * POST answers with the attachment id.
 */
export async function uploadAttachment(
  graphClient: GraphClient,
  upload: AttachmentUpload,
  source: AsyncIterable<Buffer>
): Promise<{ id?: string }> {
  const { target, name, contentType, size, accessToken, contentId } = upload;
  const inline = contentId ? { isInline: true, contentId } : {};

  if (size < INLINE_UPLOAD_LIMIT) {
    const chunks: Buffer[] = [];
    let received = 0;
    for await (const chunk of source) {
      received += chunk.length;
      if (received > size) throw new Error(`Source is longer than the declared ${size} bytes`);
      chunks.push(chunk);
    }
    if (received !== size) throw new Error(`Source ended before the declared ${size} bytes`);
    const created = (await graphClient.makeRequest(target, {
      method: 'POST',
      accessToken,
      body: JSON.stringify({
        '@odata.type': '#microsoft.graph.fileAttachment',
        name,
        contentType,
        contentBytes: Buffer.concat(chunks).toString('base64'),
        ...inline,
      }),
    })) as { id?: string };
    return { id: created?.id };
  }

  const session = (await graphClient.makeRequest(`${target}/createUploadSession`, {
    method: 'POST',
    accessToken,
    body: JSON.stringify({
      AttachmentItem: { attachmentType: 'file', name, size, contentType, ...inline },
    }),
  })) as UploadSessionResponse;
  if (!session?.uploadUrl) throw new Error('Upload session returned no uploadUrl');

  const last = await streamToSession(session.uploadUrl, size, source);
  // Outlook uses 200 for intermediate ranges; only 201 creates the attachment.
  if (last?.status !== 201) {
    throw new Error(`Attachment upload session did not complete (HTTP ${last?.status ?? 'none'})`);
  }
  return {};
}

export interface DriveUpload {
  /** The parent folder: a drive item path or a drive's root, e.g. /me/drive/root. */
  target: string;
  name: string;
  size: number;
  conflictBehavior: DriveConflictBehavior;
  accessToken?: string;
}

export interface DriveUploadResult {
  id?: string;
  name?: string;
  size?: number;
  webUrl?: string;
}

/** Passes `source` through, failing it if it is not exactly `size` bytes long. */
async function* exactly(source: AsyncIterable<Buffer>, size: number): AsyncGenerator<Buffer> {
  let received = 0;
  for await (const chunk of source) {
    received += chunk.length;
    if (received > size) throw new Error(`Source is longer than the declared ${size} bytes`);
    yield chunk;
  }
  if (received !== size) throw new Error(`Source ended before the declared ${size} bytes`);
}

/**
 * Write the bytes of `source` as a file named `upload.name` in the `upload.target`
 * folder, with one PUT to Graph (which takes up to 250 MB that way). Not an upload
 * session: its uploadUrl is on SharePoint, and once Microsoft stops putting a token in
 * those URLs a PUT there needs a SharePoint token we do not have (#924). A PUT that is cut
 * short creates nothing and leaves an existing file as it was.
 */
export async function uploadToDrive(
  graphClient: GraphClient,
  upload: DriveUpload,
  source: AsyncIterable<Buffer>
): Promise<DriveUploadResult> {
  const { target, name, size, conflictBehavior, accessToken } = upload;
  let body: Buffer | AsyncIterable<Buffer> = exactly(source, size);
  if (size <= UPLOAD_CHUNK_BYTES) {
    // Small enough to hold, so a throttled PUT can be sent again.
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(chunk);
    body = Buffer.concat(chunks);
  } else {
    // A stream cannot be sent again, so let a retriable request meet any throttling, and a
    // bad folder or token, before the first byte is read.
    await graphClient.makeRequest(`${target}?$select=id`, { accessToken });
  }

  let item: { id?: unknown; name?: unknown; size?: unknown; webUrl?: unknown } | undefined;
  try {
    item = (await graphClient.makeRequest(
      `${target}:/${encodeURIComponent(name)}:/content?@microsoft.graph.conflictBehavior=${conflictBehavior}`,
      {
        method: 'PUT',
        accessToken,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size),
        },
        body,
        // A PUT that landed but whose answer was lost would conflict with itself.
        retryThrottledOnly: true,
      }
    )) as typeof item;
  } catch (error) {
    // makeRequest throws a GraphApiError carrying httpStatus.
    if ((error as { httpStatus?: unknown }).httpStatus === 409) {
      throw new DriveNameConflictError((error as Error).message);
    }
    throw error;
  }
  if (typeof item?.id !== 'string') throw new Error('Upload returned no driveItem');
  return {
    id: item.id,
    ...(typeof item.name === 'string' && { name: item.name }),
    ...(typeof item.size === 'number' && { size: item.size }),
    ...(typeof item.webUrl === 'string' && { webUrl: item.webUrl }),
  };
}

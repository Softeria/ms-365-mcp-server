import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import { UTILITY_TOOLS } from '../src/graph-tools.js';
import { requestContext } from '../src/request-context.js';
import { AttachmentTicketStore, TICKET_PARAM } from '../src/lib/attachment-tickets.js';
import {
  configureAttachmentMinting,
  resetAttachmentMinting,
} from '../src/lib/attachment-minting.js';
import { createAttachmentHandler, createAttachmentUploadHandler } from '../src/attachment-route.js';
import { MAX_UPLOAD_BYTES } from '../src/lib/attachment-upload.js';

vi.mock('../src/logger.js', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  enableConsoleLogging: vi.fn(),
}));

/**
 * Upload tickets: the mirror image of download tickets. One PUT of a file
 * becomes an attachment in the ticket's `/attachments` collection, as the
 * identity that minted the ticket, and the ticket is burnt whatever happens.
 */
const DRAFT_ATTACHMENTS = '/me/messages/AAA/attachments';
const CHUNK = 320 * 1024 * 12;

function outlookCreated() {
  return new Response(null, {
    status: 201,
    headers: { Location: `https://graph.example${DRAFT_ATTACHMENTS}/ATT` },
  });
}

function makeReq(body: Buffer, ticketId: string, headers: Record<string, string> = {}) {
  const req = Readable.from([body]) as Readable & Record<string, unknown>;
  req.method = 'PUT';
  req.headers = { 'content-length': String(body.length), ...headers };
  req.query = { [TICKET_PARAM]: ticketId };
  return req as never;
}

function makeRes() {
  const res = {
    statusCode: 200,
    headersSent: false,
    jsonBody: undefined as unknown,
    textBody: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    type() {
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    send(body: unknown) {
      this.headersSent = true;
      this.textBody = body;
      return this;
    },
    json(body: unknown) {
      this.headersSent = true;
      this.jsonBody = body;
      return this;
    },
  };
  return res;
}

describe('upload tickets and PUT /attachment', () => {
  let store: AttachmentTicketStore;
  const graphClient = { makeRequest: vi.fn() };
  const authManager = {
    isOAuthModeEnabled: () => false,
    isMultiAccount: async () => false,
    getToken: async () => 'SERVER_OWN_TOKEN',
    getTokenForAccount: async () => 'SERVER_OWN_TOKEN',
  };
  const deps = () => ({
    store,
    getGraphClient: () => graphClient as never,
    authManager: authManager as never,
  });
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    store = new AttachmentTicketStore(120);
    configureAttachmentMinting({
      store,
      config: { base: 'https://relay.example', key: 'k', keyId: '1', ttlSeconds: 120 },
    });
    graphClient.makeRequest.mockReset();
    originalFetch = global.fetch;
  });

  afterEach(() => {
    resetAttachmentMinting();
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('an upload ticket is redeemed once and refused by the download route', async () => {
    const { id } = store.mintUploadWithToken(DRAFT_ATTACHMENTS, 'REQ_TOKEN', {
      name: 'a.txt',
      contentType: 'text/plain',
    });
    const download = createAttachmentHandler(deps());
    const res = makeRes();
    await download({ method: 'GET', query: { [TICKET_PARAM]: id } } as never, res as never);
    expect(res.statusCode).toBe(404);
    // Burnt by the refusal: the upload route cannot redeem it either.
    expect(store.redeem(id)).toBeUndefined();
  });

  it('attaches a small file inline as the identity that minted the ticket', async () => {
    graphClient.makeRequest.mockResolvedValue({ id: 'att-1' });
    const { id } = store.mintUploadWithToken(DRAFT_ATTACHMENTS, 'REQ_TOKEN', {
      name: 'a.txt',
      contentType: 'text/plain',
    });
    const handler = createAttachmentUploadHandler(deps());
    const res = makeRes();
    await handler(makeReq(Buffer.from('hello'), id), res as never);

    expect(res.statusCode).toBe(201);
    expect(res.jsonBody).toEqual({ ok: true, name: 'a.txt', size: 5, id: 'att-1' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(graphClient.makeRequest).toHaveBeenCalledTimes(1);
    const [target, options] = graphClient.makeRequest.mock.calls[0];
    expect(target).toBe(DRAFT_ATTACHMENTS);
    expect(options.method).toBe('POST');
    expect(options.accessToken).toBe('REQ_TOKEN');
    expect(JSON.parse(options.body)).toEqual({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'a.txt',
      contentType: 'text/plain',
      contentBytes: Buffer.from('hello').toString('base64'),
    });
    // Single use.
    const again = makeRes();
    await handler(makeReq(Buffer.from('hello'), id), again as never);
    expect(again.statusCode).toBe(404);
  });

  it('attaches inline under the Content-ID the ticket carries', async () => {
    graphClient.makeRequest.mockResolvedValue({ id: 'att-2' });
    const { id } = store.mintUploadWithToken(DRAFT_ATTACHMENTS, 'REQ_TOKEN', {
      name: 'photo.png',
      contentType: 'image/png',
      contentId: 'signature-photo',
    });
    const handler = createAttachmentUploadHandler(deps());
    const res = makeRes();
    await handler(makeReq(Buffer.from('png'), id), res as never);

    expect(res.statusCode).toBe(201);
    expect(res.jsonBody).toEqual({
      ok: true,
      name: 'photo.png',
      size: 3,
      id: 'att-2',
      contentId: 'signature-photo',
    });
    expect(JSON.parse(graphClient.makeRequest.mock.calls[0][1].body)).toEqual({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'photo.png',
      contentType: 'image/png',
      contentBytes: Buffer.from('png').toString('base64'),
      isInline: true,
      contentId: 'signature-photo',
    });
  });

  it('marks a large inline file inline in its upload session', async () => {
    const size = CHUNK;
    graphClient.makeRequest.mockResolvedValue({ uploadUrl: 'https://up.example/session' });
    global.fetch = vi.fn(async () => outlookCreated()) as never;
    const { id } = store.mintUpload(DRAFT_ATTACHMENTS, undefined, {
      name: 'banner.png',
      contentType: 'image/png',
      contentId: 'banner',
    });
    const handler = createAttachmentUploadHandler(deps());
    const res = makeRes();
    await handler(makeReq(Buffer.alloc(size, 1), id), res as never);

    expect(res.statusCode).toBe(201);
    expect(JSON.parse(graphClient.makeRequest.mock.calls[0][1].body).AttachmentItem).toEqual({
      attachmentType: 'file',
      name: 'banner.png',
      size,
      contentType: 'image/png',
      isInline: true,
      contentId: 'banner',
    });
  });

  it('streams a large file through an upload session in Graph-sized chunks', async () => {
    const size = 4 * 1024 * 1024;
    graphClient.makeRequest.mockResolvedValue({ uploadUrl: 'https://up.example/session' });
    const puts: Array<{ range: string; length: number }> = [];
    global.fetch = vi.fn(
      async (_url: unknown, init: { headers: Record<string, string>; body: ArrayBuffer }) => {
        puts.push({ range: init.headers['Content-Range'], length: init.body.byteLength });
        if (puts.length === 1) {
          return Response.json({ nextExpectedRanges: [`${CHUNK}-`] }, { status: 200 });
        }
        if (puts.length === 2) return outlookCreated();
        throw new Error('Unexpected Outlook upload PUT');
      }
    ) as never;

    const { id } = store.mintUpload(DRAFT_ATTACHMENTS, undefined, {
      name: 'big.bin',
      contentType: 'application/octet-stream',
    });
    const handler = createAttachmentUploadHandler(deps());
    const res = makeRes();
    await handler(makeReq(Buffer.alloc(size, 1), id), res as never);

    expect(res.statusCode).toBe(201);
    expect(res.jsonBody).toEqual({ ok: true, name: 'big.bin', size });
    const [sessionTarget, sessionOptions] = graphClient.makeRequest.mock.calls[0];
    expect(sessionTarget).toBe(`${DRAFT_ATTACHMENTS}/createUploadSession`);
    expect(sessionOptions.accessToken).toBe('SERVER_OWN_TOKEN');
    expect(JSON.parse(sessionOptions.body).AttachmentItem).toEqual({
      attachmentType: 'file',
      name: 'big.bin',
      size,
      contentType: 'application/octet-stream',
    });
    expect(puts).toEqual([
      { range: `bytes 0-${CHUNK - 1}/${size}`, length: CHUNK },
      { range: `bytes ${CHUNK}-${size - 1}/${size}`, length: size - CHUNK },
    ]);
  });

  it.each([200, 202])(
    'rejects a calendar attachment without a final 201 (got %i)',
    async (status) => {
      const target = '/me/events/AAA/attachments';
      graphClient.makeRequest.mockResolvedValue({ uploadUrl: 'https://up.example/session' });
      const fetch = vi
        .fn(async (): Promise<Response> => {
          throw new Error('Unexpected Outlook upload PUT');
        })
        .mockResolvedValueOnce(
          Response.json({ nextExpectedRanges: [`${CHUNK}-`] }, { status: 200 })
        )
        .mockResolvedValueOnce(Response.json({ nextExpectedRanges: [`${CHUNK}-`] }, { status }));
      global.fetch = fetch as never;
      const { id } = store.mintUpload(target, undefined, {
        name: 'big.bin',
        contentType: 'application/octet-stream',
      });
      const handler = createAttachmentUploadHandler(deps());
      const res = makeRes();
      await handler(makeReq(Buffer.alloc(CHUNK + 1), id), res as never);

      expect(graphClient.makeRequest.mock.calls[0][0]).toBe(`${target}/createUploadSession`);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(res.statusCode).toBe(502);
      expect(res.jsonBody).toBeUndefined();
    }
  );

  it('requires Content-Length and refuses oversize or empty uploads', async () => {
    const handler = createAttachmentUploadHandler(deps());
    const mint = () =>
      store.mintUploadWithToken(DRAFT_ATTACHMENTS, 'REQ_TOKEN', {
        name: 'a.txt',
        contentType: 'text/plain',
      }).id;

    const noLength = makeRes();
    const req = makeReq(Buffer.from('x'), mint());
    delete (req as unknown as { headers: Record<string, string> }).headers['content-length'];
    await handler(req, noLength as never);
    expect(noLength.statusCode).toBe(411);

    const tooBig = makeRes();
    await handler(
      makeReq(Buffer.from('x'), mint(), { 'content-length': String(MAX_UPLOAD_BYTES + 1) }),
      tooBig as never
    );
    expect(tooBig.statusCode).toBe(413);

    const empty = makeRes();
    await handler(makeReq(Buffer.alloc(0), mint()), empty as never);
    expect(empty.statusCode).toBe(400);
    expect(graphClient.makeRequest).not.toHaveBeenCalled();
  });
});

describe('get-upload-url', () => {
  const tool = UTILITY_TOOLS.find((t) => t.name === 'get-upload-url')!;
  let store: AttachmentTicketStore;

  function ctx() {
    return {
      graphClient: {} as never,
      authManager: {
        isOAuthModeEnabled: () => false,
        isMultiAccount: async () => false,
        getToken: async () => 'SERVER_OWN_TOKEN',
        getTokenForAccount: async () => 'SERVER_OWN_TOKEN',
      } as never,
      multiAccount: false,
      accountNames: [],
    };
  }

  function parse(result: { content: Array<{ text: string }> }) {
    return JSON.parse(result.content[0].text);
  }

  beforeEach(() => {
    store = new AttachmentTicketStore(120);
    configureAttachmentMinting({
      store,
      config: { base: 'https://relay.example', key: 'k', keyId: '1', ttlSeconds: 120 },
    });
  });

  afterEach(() => {
    resetAttachmentMinting();
  });

  it('mints an upload ticket that keeps the request token', async () => {
    const result = await requestContext.run({ accessToken: 'REQ_TOKEN' }, () =>
      tool.execute(
        { target: DRAFT_ATTACHMENTS, name: 'report.pdf', contentType: 'application/pdf' },
        ctx()
      )
    );
    expect(result.isError).toBeFalsy();
    const body = parse(result as never);
    expect(body.method).toBe('PUT');
    expect(body.singleUse).toBe(true);
    expect(body.maxBytes).toBe(MAX_UPLOAD_BYTES);
    const ticketId = new URL(body.uploadUrl).searchParams.get(TICKET_PARAM)!;
    const ticket = store.redeem(ticketId);
    expect(ticket).toMatchObject({
      kind: 'request-token',
      accessToken: 'REQ_TOKEN',
      purpose: 'upload',
      target: DRAFT_ATTACHMENTS,
      name: 'report.pdf',
      contentType: 'application/pdf',
    });
  });

  it('mints a bare upload URL when no key is configured, redeemable by its ticket', async () => {
    configureAttachmentMinting({
      store,
      config: { base: 'https://relay.example', keyId: '1', ttlSeconds: 120 },
    });
    const result = await tool.execute({ target: DRAFT_ATTACHMENTS, name: 'a.txt' }, ctx());
    const url = new URL(parse(result as never).uploadUrl);
    expect([...url.searchParams.keys()]).toEqual([TICKET_PARAM]);
    expect(store.redeem(url.searchParams.get(TICKET_PARAM)!)).toMatchObject({
      purpose: 'upload',
      target: DRAFT_ATTACHMENTS,
    });
  });

  it('records contentId on the ticket and refuses a malformed one', async () => {
    const ok = await tool.execute(
      {
        target: DRAFT_ATTACHMENTS,
        name: 'photo.png',
        contentType: 'image/png',
        contentId: 'louis.photo@upsters',
      },
      ctx()
    );
    expect(ok.isError).toBeFalsy();
    const ticketId = new URL(parse(ok as never).uploadUrl).searchParams.get(TICKET_PARAM)!;
    expect(store.redeem(ticketId)).toMatchObject({ contentId: 'louis.photo@upsters' });

    for (const contentId of ['<photo>', 'a b', '"x"', '-lead', 'x'.repeat(101)]) {
      const result = await tool.execute(
        { target: DRAFT_ATTACHMENTS, name: 'photo.png', contentId },
        ctx()
      );
      expect(result.isError, contentId).toBe(true);
    }
    expect(store.size()).toBe(0);
  });

  it('refuses anything but a message or event attachments collection', async () => {
    for (const target of [
      '/me/messages/AAA/attachments/BBB/$value',
      '/me/drive/root/children',
      '/me/messages/AAA/attachments?x=1',
      'me/messages/AAA/attachments',
    ]) {
      const result = await tool.execute({ target, name: 'a.txt' }, ctx());
      expect(result.isError, target).toBe(true);
      expect(store.size()).toBe(0);
    }
  });

  it('answers with an error when attachment URLs are not enabled', async () => {
    resetAttachmentMinting();
    const result = await tool.execute({ target: DRAFT_ATTACHMENTS, name: 'a.txt' }, ctx());
    expect(result.isError).toBe(true);
    expect(parse(result as never).error).toMatch(/--enable-attachment-urls/);
  });

  it('names the small-file tool that fits the target when attachment URLs are not enabled', async () => {
    resetAttachmentMinting();
    for (const [target, expected] of [
      [DRAFT_ATTACHMENTS, 'add-mail-attachment'],
      ['/me/events/EEE/attachments', 'add-calendar-event-attachment'],
      ['/users/shared@example.com/messages/AAA/attachments', 'add-shared-mailbox-attachment'],
    ]) {
      const result = await tool.execute({ target, name: 'a.txt' }, ctx());
      expect(parse(result as never).error, target).toContain(`with ${expected} (`);
    }
  });
});

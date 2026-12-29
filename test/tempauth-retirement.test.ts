import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GraphClient from '../src/graph-client.js';
import { createAttachmentUploadHandler } from '../src/attachment-route.js';
import { AttachmentTicketStore, TICKET_PARAM } from '../src/lib/attachment-tickets.js';
import { __resetSharedBreakerForTests, getSharedBreaker } from '../src/lib/graph-resilience.js';

vi.mock('../src/logger.js', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  enableConsoleLogging: vi.fn(),
}));

/**
 * Microsoft is retiring the token in SharePoint download URLs (#924). These run against a
 * real HTTP Graph and SharePoint, because what breaks is fetch itself: it drops
 * Authorization when /content redirects to the other host.
 */
const BYTES = Buffer.from('hello from drive\n');
const ITEM = '/drives/D1/items/I1';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void;
const servers: http.Server[] = [];
let graphLog: string[];
let sharePointAuth: Array<string | undefined>;
let graph: Handler;
let sharePoint: string;
let client: GraphClient;

async function listen(handler: Handler): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(chunk as Buffer);
    } catch {
      return; // the client went away
    }
    handler(req, res, Buffer.concat(chunks));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  graphLog = [];
  sharePointAuth = [];
  sharePoint = await listen((req, res) => {
    sharePointAuth.push(req.headers.authorization);
    const ok = req.url?.includes('tempauth');
    res.writeHead(ok ? 200 : 401).end(ok ? BYTES : '401 UNAUTHORIZED');
  });
  const base = await listen((req, res, body) => {
    graphLog.push(`${req.method} ${req.url}`);
    graph(req, res, body);
  });
  vi.stubEnv('MS365_MCP_GRAPH_BASE_URL', base);
  __resetSharedBreakerForTests();
  client = new GraphClient(
    { getToken: async () => 'TOKEN' } as never,
    { clientId: 'c', tenantId: 't', cloudType: 'global' } as never
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  __resetSharedBreakerForTests();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** A tenant without pre-authenticated URLs. */
const revoked: Handler = (req, res) => {
  const [url, query] = req.url!.split('?');
  if (url === `/v1.0${ITEM}/contentStream` && !query) {
    res.writeHead(200, { 'content-type': 'application/pdf' }).end(BYTES);
  } else if (url.endsWith('/content')) {
    res.writeHead(302, { location: `${sharePoint}/download.aspx` }).end();
  } else {
    res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"code":"bad"}}');
  }
};

describe('drive downloads when SharePoint URLs carry no token', () => {
  beforeEach(() => {
    graph = revoked;
  });

  it('download-bytes gets the file from /contentStream', async () => {
    const result = await client.graphRequest(`${ITEM}/content`, { forceBinary: true });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0].text as string);
    expect(Buffer.from(body.contentBytes, 'base64')).toEqual(BYTES);
    expect(body.contentType).toBe('application/pdf');
    expect(graphLog).toEqual([`GET /v1.0${ITEM}/content`, `GET /v1.0${ITEM}/contentStream`]);
    expect(sharePointAuth).toEqual([undefined]);
  });

  it('download-bytes-to-file does too', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ms365-924-'));
    try {
      const file = path.join(dir, 'a.pdf');
      await client.downloadToFile(`${ITEM}/content`, file);
      expect(await readFile(file)).toEqual(BYTES);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('and so do the links this server mints', async () => {
    const stream = await client.downloadStream(`${ITEM}/content`);
    expect(Buffer.from(await new Response(stream.body).arrayBuffer())).toEqual(BYTES);
  });

  it.each([`${ITEM}/content?format=pdf`, `${ITEM}/versions/1.0/content`])(
    'explains itself when there is no stream to fall back to: %s',
    async (target) => {
      const result = await client.graphRequest(target, { forceBinary: true });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/no longer issues pre-authenticated/);
      expect(result.content[0].text).toMatch(/Signing in again will not help/);
    }
  );

  it.each(['/me/drive/root:/Docs/a.pdf:', '/me/drive/root/children/a.pdf', '/shares/S/driveItem'])(
    'falls back for a file addressed as %s',
    async (item) => {
      graph = (req, res) =>
        req.url!.endsWith('/contentStream')
          ? res.writeHead(200).end(BYTES)
          : res.writeHead(302, { location: `${sharePoint}/download.aspx` }).end();
      const result = await client.graphRequest(`${item}/content`, { forceBinary: true });
      expect(result.isError).toBeFalsy();
      expect(graphLog[1]).toBe(`GET /v1.0${item}/contentStream`);
    }
  );

  it('leaves the 401 of a resource that is not a drive item alone', async () => {
    const result = await client.graphRequest('/me/onenote/pages/P1/content', {});
    expect(result.isError).toBe(true);
    expect(graphLog).toHaveLength(1);
  });
});

describe('drive downloads otherwise', () => {
  it('follows the redirect once when the URL carries a token', async () => {
    graph = (_req, res) =>
      res.writeHead(302, { location: `${sharePoint}/download.aspx?tempauth=x` }).end();
    const result = await client.graphRequest(`${ITEM}/content`, { forceBinary: true });
    expect(result.isError).toBeFalsy();
    expect(graphLog).toHaveLength(1);
  });

  it('does not retry a 401 from Graph itself', async () => {
    graph = (_req, res) =>
      res.writeHead(401).end('{"error":{"code":"InvalidAuthenticationToken"}}');
    const result = await client.graphRequest(`${ITEM}/content`, { forceBinary: true });
    expect(result.isError).toBe(true);
    expect(graphLog).toHaveLength(1);
  });
});

describe('request bodies for drive uploads', () => {
  const PUT = `${ITEM}:/a.bin:/content`;
  async function* chunks(count: number, failAt = Infinity) {
    for (let i = 0; i < count; i++) {
      if (i === failAt) throw new Error('caller went away');
      yield Buffer.alloc(1000, i);
    }
  }
  const put = (body: Buffer | AsyncIterable<Buffer>, size: number) =>
    client.makeRequest(PUT, {
      method: 'PUT',
      headers: { 'Content-Length': String(size) },
      body,
      retryThrottledOnly: true,
    });

  it('streams with the declared length and the token', async () => {
    let seen: unknown;
    graph = (req, res, body) => {
      seen = [req.headers['content-length'], req.headers.authorization, body.length];
      res.writeHead(201, { 'content-type': 'application/json' }).end('{"id":"NEW"}');
    };
    await expect(put(chunks(5), 5000)).resolves.toEqual({ id: 'NEW' });
    expect(seen).toEqual(['5000', 'Bearer TOKEN', 5000]);
  });

  it("reports a caller that goes away as that, not as Graph's failure", async () => {
    graph = (_req, res) => res.writeHead(201).end('{"id":"NEW"}');
    await expect(put(chunks(5, 2), 5000)).rejects.toThrow('caller went away');
    expect(getSharedBreaker().getState().failures).toBe(0);
    expect(graphLog).toEqual([]);
  });

  it('times out when Graph does not answer a finished upload', async () => {
    vi.stubEnv('MS365_MCP_GRAPH_TIMEOUT_MS', '50');
    graph = () => undefined;
    await expect(put(chunks(1), 1000)).rejects.toThrow(/abort/i);
  });

  it('counts a throttled stream as a Graph failure, and sends it once', async () => {
    graph = (_req, res) => res.writeHead(429, { 'retry-after': '0' }).end();
    await expect(put(chunks(5), 5000)).rejects.toThrow('429');
    expect(graphLog).toHaveLength(1);
    expect(getSharedBreaker().getState().failures).toBe(1);
  });

  it('times out when Graph stops reading halfway', async () => {
    vi.stubEnv('MS365_MCP_GRAPH_TIMEOUT_MS', '200');
    const stalled = http.createServer(() => undefined); // never reads the body
    servers.push(stalled);
    await new Promise<void>((resolve) => stalled.listen(0, '127.0.0.1', resolve));
    const port = (stalled.address() as AddressInfo).port;
    vi.stubEnv('MS365_MCP_GRAPH_BASE_URL', `http://127.0.0.1:${port}`);
    async function* big() {
      for (let i = 0; i < 64; i++) yield Buffer.alloc(1024 * 1024);
    }
    await expect(put(big(), 64 * 1024 * 1024)).rejects.toThrow(/abort/i);
    expect(getSharedBreaker().getState().failures).toBe(1);
  });

  it('leaves no timer behind when Graph answers before the body is read', async () => {
    const early = http.createServer((_req, res) => res.writeHead(409).end('{}'));
    servers.push(early);
    await new Promise<void>((resolve) => early.listen(0, '127.0.0.1', resolve));
    const port = (early.address() as AddressInfo).port;
    vi.stubEnv('MS365_MCP_GRAPH_BASE_URL', `http://127.0.0.1:${port}`);
    vi.stubEnv('MS365_MCP_GRAPH_TIMEOUT_MS', '54321');
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    async function* slow() {
      yield Buffer.alloc(1000);
      await new Promise((resolve) => setTimeout(resolve, 100));
      yield Buffer.alloc(1000);
    }
    await expect(put(slow(), 2000)).rejects.toThrow('409');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const ours = set.mock.results.filter((_r, i) => set.mock.calls[i][1] === 54321);
    const cleared = clear.mock.calls.map(([timer]) => timer);
    set.mockRestore();
    clear.mockRestore();
    expect(ours.length).toBeGreaterThan(0);
    for (const timer of ours) expect(cleared).toContain(timer.value);
  });

  it('does not count a slow caller against the timeout', async () => {
    vi.stubEnv('MS365_MCP_GRAPH_TIMEOUT_MS', '100');
    graph = (_req, res) => res.writeHead(201).end('{"id":"NEW"}');
    async function* slow() {
      for (let i = 0; i < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        yield Buffer.alloc(1000);
      }
    }
    await expect(put(slow(), 4000)).resolves.toEqual({ id: 'NEW' });
  });

  it.each([
    [429, 2],
    [503, 1],
  ])('sends a held body again after 429 only: %i', async (status, requests) => {
    graph = (_req, res) =>
      graphLog.length === 1
        ? res.writeHead(status, { 'retry-after': '0' }).end()
        : res.writeHead(201).end('{"id":"NEW"}');
    await put(Buffer.alloc(10), 10).catch(() => undefined);
    expect(graphLog).toHaveLength(requests);
  });
});

describe('a large upload through a minted URL', () => {
  const SIZE = 20 * 1024 * 1024;

  async function mintUpload(answer: http.RequestListener) {
    const server = http.createServer(answer);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const graphPort = (server.address() as AddressInfo).port;
    vi.stubEnv('MS365_MCP_GRAPH_BASE_URL', `http://127.0.0.1:${graphPort}`);

    const store = new AttachmentTicketStore(120);
    const app = express();
    const handler = createAttachmentUploadHandler({
      store,
      getGraphClient: () => client,
      authManager: { getTokenForAccount: async () => 'TOKEN' } as never,
    } as never);
    let handled: Promise<unknown> | undefined;
    app.put('/attachment', (req, res) => {
      handled = Promise.resolve(handler(req, res));
    });
    const relay = http.createServer(app);
    servers.push(relay);
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const { id } = store.mintUpload('/me/drive/items/F', undefined, {
      name: 'a.bin',
      contentType: 'application/octet-stream',
      drive: { conflictBehavior: 'fail' },
    });
    return {
      options: {
        port: (relay.address() as AddressInfo).port,
        method: 'PUT',
        path: `/attachment?${TICKET_PARAM}=${id}`,
        headers: { 'content-length': SIZE },
      },
      handled: () => handled,
    };
  }

  it('gives the uploader our 409 when Graph refuses before reading it', async () => {
    const { options } = await mintUpload((req, res) => {
      if (req.method === 'GET') res.writeHead(200).end('{"id":"FOLDER"}');
      else res.writeHead(409).end('{"error":{"code":"nameAlreadyExists"}}');
    });
    const answer = await new Promise<string>((resolve, reject) => {
      const req = http.request(options, async (res) => {
        let text = '';
        for await (const chunk of res) text += chunk;
        // Many clients read the answer only once they have sent everything
        await sent;
        resolve(`${res.statusCode} ${text}`);
      });
      req.on('error', reject);
      const sent = new Promise((done) => req.on('finish', done));
      let left = SIZE / 65536;
      const send = () => {
        if (left-- === 0) return req.end();
        req.write(Buffer.alloc(65536), () => setImmediate(send));
      };
      send();
    });
    expect(answer).toMatch(/^409 .*conflictBehavior/);
  });

  it('survives an uploader that goes away before the upload to Graph starts', async () => {
    const methods: string[] = [];
    let checking = () => {};
    const checked = new Promise<void>((resolve) => (checking = resolve));
    let answerCheck = () => {};
    const { options, handled } = await mintUpload((req, res) => {
      methods.push(req.method!);
      answerCheck = () => res.writeHead(200).end('{"id":"FOLDER"}');
      checking();
    });
    const req = http.request(options);
    req.on('error', () => undefined);
    req.write(Buffer.alloc(1000));
    await checked;
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    answerCheck();
    await handled();
    expect(methods[0]).toBe('GET');
    expect(getSharedBreaker().getState().failures).toBe(0);
  });

  it('stops, without blaming Graph, when the uploader goes away', async () => {
    let received = 0;
    let started = () => {};
    const uploading = new Promise<void>((resolve) => (started = resolve));
    let completed: boolean | undefined;
    const { options, handled } = await mintUpload((req, res) => {
      if (req.method === 'GET') return res.writeHead(200).end('{"id":"FOLDER"}');
      req.on('data', (chunk) => {
        received += chunk.length;
        started();
      });
      req.on('error', () => undefined);
      req.on('close', () => (completed = req.complete));
    });
    const req = http.request(options);
    req.on('error', () => undefined);
    req.write(Buffer.alloc(1024 * 1024));
    await uploading;
    req.destroy();
    await vi.waitFor(() => expect(completed).toBe(false));
    await handled();
    expect(received).toBeLessThan(SIZE);
    expect(getSharedBreaker().getState().failures).toBe(0);
  });
});

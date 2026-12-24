import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import MicrosoftGraphServer from '../src/server.js';
import type AuthManager from '../src/auth.js';

vi.mock('../src/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() },
  enableConsoleLogging: vi.fn(),
}));

const MODERN = '2026-07-28';

async function freePort(): Promise<number> {
  const s: Server = createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

function fakeAuthManager(): AuthManager {
  return {
    isOAuthModeEnabled: () => false,
    isMultiAccount: async () => false,
    listAccounts: async () => [],
    getToken: async () => 'SERVER_OWN_TOKEN',
    getTokenForAccount: async () => 'SERVER_OWN_TOKEN',
  } as unknown as AuthManager;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const rejected = () => json(401, { error: { code: 'InvalidAuthenticationToken' } });

describe.each(['legacy', 'modern'])('Graph 401 on /mcp, %s era', (era) => {
  const savedEnv = { ...process.env };
  const realFetch = globalThis.fetch;
  let server: MicrosoftGraphServer;
  let base: string;
  let graphResponses: Response[];

  beforeEach(async () => {
    process.env.MS365_MCP_RATE_LIMIT_DISABLED = 'true';
    delete process.env.MS365_MCP_PUBLIC_URL;
    delete process.env.MS365_MCP_BASE_URL;
    graphResponses = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).startsWith('http://127.0.0.1:')) return realFetch(input, init);
      return graphResponses.shift() ?? rejected();
    });
    const port = await freePort();
    server = new MicrosoftGraphServer(fakeAuthManager(), {
      http: `127.0.0.1:${port}`,
      enabledTools: '^(get-current-user|list-mail-messages)$',
    });
    await server.initialize('0.0.0-test');
    await server.start();
    base = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await server.stop();
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
  });

  function toolCall(name: string, args: Record<string, unknown> = {}) {
    const meta = {
      'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    return {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args, ...(era === 'modern' ? { _meta: meta } : {}) },
    };
  }

  function post(body: unknown, name: string): Promise<Response> {
    return fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer OPAQUE_TOKEN',
        ...(era === 'modern'
          ? { 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': name }
          : {}),
      },
      body: JSON.stringify(body),
    });
  }

  it('answers 401 with a challenge when Graph rejects the bearer token', async () => {
    const response = await post(toolCall('get-current-user'), 'get-current-user');

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toMatch(
      /^Bearer resource_metadata=".*\/\.well-known\/oauth-protected-resource", error="invalid_token"/
    );
  });

  it('keeps the tool result for other Graph 401 codes', async () => {
    graphResponses.push(json(401, { error: { code: 'Unauthorized' } }));

    const response = await post(toolCall('get-current-user'), 'get-current-user');

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect((await response.json()).result.isError).toBe(true);
  });

  it('keeps the response when Graph already accepted the token in the same request', async () => {
    graphResponses.push(
      json(200, {
        value: [{ id: '1' }],
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$skip=1',
      })
    );

    const response = await post(
      toolCall('list-mail-messages', { fetchAllPages: true }),
      'list-mail-messages'
    );

    expect(graphResponses).toHaveLength(0);
    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
  });

  it.runIf(era === 'legacy')('leaves JSON-RPC batch responses unchanged', async () => {
    const response = await post([toolCall('get-current-user')], 'get-current-user');

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
  });
});

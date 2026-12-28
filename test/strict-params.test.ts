import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type AuthManager from '../src/auth.js';
import type { GraphClient } from '../src/graph-client.js';
import {
  registerDiscoveryTools,
  registerGraphTools,
  type GraphToolRegistrationOptions,
} from '../src/graph-tools.js';
import logger from '../src/logger.js';
import MicrosoftGraphServer from '../src/server.js';

const clients: Client[] = [];

afterEach(async () => {
  delete process.env.MS365_MCP_STRICT_PARAMS;
  delete process.env.MS365_MCP_REQUIRE_CONFIRM;
  delete process.env.MS365_MCP_REDACT_PII;
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

function createMockGraphClient() {
  const graphRequest = vi.fn().mockResolvedValue({
    content: [{ type: 'text', text: JSON.stringify({ value: [] }) }],
  });
  const serialize = vi.fn((data: unknown) => JSON.stringify(data));
  return {
    graphClient: { graphRequest, serialize } as unknown as GraphClient,
    graphRequest,
  };
}

async function connectMcp(
  options: GraphToolRegistrationOptions = {},
  discovery = false
): Promise<{
  client: Client;
  graphRequest: ReturnType<typeof vi.fn>;
}> {
  const { graphClient, graphRequest } = createMockGraphClient();
  const server = new McpServer({ name: 'strict-params-test', version: '1.0.0' });
  if (discovery) {
    registerDiscoveryTools(server, graphClient, options);
  } else {
    registerGraphTools(server, graphClient, options);
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'strict-params-client', version: '1.0.0' });
  await client.connect(clientTransport);
  clients.push(client);
  return { client, graphRequest };
}

function parseErrorText(result: { content?: unknown }): Record<string, unknown> {
  const items = result.content as Array<{ type: string; text?: string }>;
  return JSON.parse(items[0].text ?? '{}') as Record<string, unknown>;
}

describe('strict-params mode (issue #861)', () => {
  const toolFilter =
    '^(get-calendar-view|get-shared-calendar-view|list-mail-messages|list-shared-mailbox-messages|list-mail-folder-messages|list-shared-mailbox-folder-messages|get-mail-message|create-draft-email|create-shared-mailbox-draft|search-files|download-bytes)$';

  describe('default mode (strictParams disabled)', () => {
    it('preserves warning-and-drop behavior when unknown parameters are passed', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
      });

      const result = await client.callTool({
        name: 'get-calendar-view',
        arguments: {
          startDateTime: '2026-01-01T00:00:00Z',
          endDateTime: '2026-01-02T00:00:00Z',
          userId: 'colleague@example.com',
        },
      });

      expect(result.isError).toBeFalsy();
      expect(graphRequest).toHaveBeenCalledOnce();
      expect(graphRequest.mock.calls[0][0]).toContain('/me/calendarView');
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('Dropping unrecognized parameter')
        )
      ).toBe(true);
    });
  });

  describe('strict mode enabled via registration option', () => {
    it('rejects userId on get-calendar-view before calling Graph and suggests the shared twin', async () => {
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: true,
      });

      const result = await client.callTool({
        name: 'get-calendar-view',
        arguments: {
          startDateTime: '2026-01-01T00:00:00Z',
          endDateTime: '2026-01-02T00:00:00Z',
          userId: 'colleague@example.com',
        },
      });

      expect(result.isError).toBe(true);
      expect(graphRequest).not.toHaveBeenCalled();
      const payload = parseErrorText(result);
      expect(payload).toMatchObject({
        error: 'unknown_parameter',
        tool: 'get-calendar-view',
        parameters: ['userId'],
        suggestedTool: 'get-shared-calendar-view',
      });
      expect(payload.message).toContain("'userId'");
      expect(payload.message).toContain("'get-calendar-view'");
      expect(payload.message).toContain("'get-shared-calendar-view'");
      expect(JSON.stringify(payload)).not.toContain('colleague@example.com');
    });

    it('does not suggest a twin tool that is not registered on this server (personal mode)', async () => {
      const { client, graphRequest } = await connectMcp({
        orgMode: false,
        enabledTools: toolFilter,
        strictParams: true,
      });

      const result = await client.callTool({
        name: 'get-calendar-view',
        arguments: {
          startDateTime: '2026-01-01T00:00:00Z',
          endDateTime: '2026-01-02T00:00:00Z',
          userId: 'colleague@example.com',
        },
      });

      expect(result.isError).toBe(true);
      expect(graphRequest).not.toHaveBeenCalled();
      const payload = parseErrorText(result);
      expect(payload).toMatchObject({
        error: 'unknown_parameter',
        tool: 'get-calendar-view',
        parameters: ['userId'],
      });
      expect(payload.suggestedTool).toBeUndefined();
      expect(payload.message).not.toContain('get-shared-calendar-view');
    });

    it('refuses a $ option no spec declares, and reports an empty one as unknown', async () => {
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: true,
      });

      const refused = await client.callTool({
        name: 'get-mail-message',
        arguments: { messageId: 'm1', $format: 'text/vtt' },
      });
      expect(refused.isError).toBe(true);
      expect(parseErrorText(refused)).toMatchObject({
        error: 'invalid_query_parameter',
        parameter: '$format',
      });

      const empty = await client.callTool({
        name: 'get-mail-message',
        arguments: { messageId: 'm1', $format: '' },
      });
      expect(empty.isError).toBe(true);
      expect(parseErrorText(empty)).toMatchObject({
        error: 'unknown_parameter',
        parameters: ['$format'],
      });
      expect(graphRequest).not.toHaveBeenCalled();
    });

    it('rejects multiple unknown parameters together on list-mail-messages before calling Graph', async () => {
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: true,
      });

      const result = await client.callTool({
        name: 'list-mail-messages',
        arguments: {
          mailFolderId: 'inbox',
          userId: 'colleague@example.com',
          top: 10,
        },
      });

      expect(result.isError).toBe(true);
      expect(graphRequest).not.toHaveBeenCalled();
      const payload = parseErrorText(result);
      expect(payload).toMatchObject({
        error: 'unknown_parameter',
        tool: 'list-mail-messages',
        parameters: ['mailFolderId', 'userId'],
      });
      expect(payload.suggestedTool).toBeUndefined();
      expect(payload.message).toContain("'mailFolderId'");
      expect(payload.message).toContain("'userId'");
    });

    it('suggests the shared twin when userId is the only unknown parameter on mail tools', async () => {
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: true,
      });

      const folderResult = await client.callTool({
        name: 'list-mail-folder-messages',
        arguments: {
          mailFolderId: 'inbox',
          userId: 'shared@example.com',
        },
      });

      expect(folderResult.isError).toBe(true);
      expect(graphRequest).not.toHaveBeenCalled();
      expect(parseErrorText(folderResult)).toMatchObject({
        error: 'unknown_parameter',
        tool: 'list-mail-folder-messages',
        parameters: ['userId'],
        suggestedTool: 'list-shared-mailbox-folder-messages',
      });
    });

    it('still accepts valid flattened body fields, OData options, and kebab-case path params', async () => {
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: true,
      });

      // 1. Flattened body fields (#569) must NOT be falsely rejected
      const draftResult = await client.callTool({
        name: 'create-draft-email',
        arguments: {
          subject: 'Quarterly review',
          body: { contentType: 'text', content: 'Hello team' },
          toRecipients: [{ emailAddress: { address: 'alice@example.com' } }],
        },
      });
      expect(draftResult.isError).toBeFalsy();
      expect(graphRequest).toHaveBeenCalledTimes(1);
      expect(JSON.parse(graphRequest.mock.calls[0][1].body as string)).toEqual({
        subject: 'Quarterly review',
        body: { contentType: 'text', content: 'Hello team' },
        toRecipients: [{ emailAddress: { address: 'alice@example.com' } }],
      });

      // 2. Both bare and $-prefixed OData params + control params must be accepted
      const listResult = await client.callTool({
        name: 'list-mail-messages',
        arguments: {
          $top: 5,
          select: 'id,subject',
          includeHeaders: true,
        },
      });
      expect(listResult.isError).toBeFalsy();
      expect(graphRequest).toHaveBeenCalledTimes(2);
      expect(graphRequest.mock.calls[1][0]).toContain('$top=5');
      expect(graphRequest.mock.calls[1][0]).toContain('$select=id,subject');

      // 3. Calendar-specific control params on calendar tools must be accepted
      const calResult = await client.callTool({
        name: 'get-calendar-view',
        arguments: {
          startDateTime: '2026-01-01T00:00:00Z',
          endDateTime: '2026-01-02T00:00:00Z',
          timezone: 'UTC',
          expandExtendedProperties: true,
        },
      });
      expect(calResult.isError).toBeFalsy();
      expect(graphRequest).toHaveBeenCalledTimes(3);

      // 4. fixedBody bodyParams (search-files) must be accepted
      const searchResult = await client.callTool({
        name: 'search-files',
        arguments: {
          queryString: 'roadmap',
          size: 5,
          from: 0,
          fields: ['title'],
        },
      });
      expect(searchResult.isError).toBeFalsy();
      expect(graphRequest).toHaveBeenCalledTimes(4);
    });

    it('rejects only the unknown parameter when mixed with valid flattened body fields', async () => {
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: true,
      });

      const result = await client.callTool({
        name: 'create-draft-email',
        arguments: {
          subject: 'Quarterly review',
          body: { contentType: 'text', content: 'Hello team' },
          userId: 'colleague@example.com',
        },
      });

      expect(result.isError).toBe(true);
      expect(graphRequest).not.toHaveBeenCalled();
      expect(parseErrorText(result)).toMatchObject({
        error: 'unknown_parameter',
        tool: 'create-draft-email',
        parameters: ['userId'],
        suggestedTool: 'create-shared-mailbox-draft',
      });
    });

    it('rejects read-only entity fields like id on write tools in strict mode', async () => {
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: true,
      });

      const result = await client.callTool({
        name: 'create-draft-email',
        arguments: {
          subject: 'Quarterly review',
          body: { contentType: 'text', content: 'Hello team' },
          id: 'AAMk-echoed-id',
        },
      });

      expect(result.isError).toBe(true);
      expect(graphRequest).not.toHaveBeenCalled();
      expect(parseErrorText(result)).toMatchObject({
        error: 'unknown_parameter',
        tool: 'create-draft-email',
        parameters: ['id'],
      });
    });

    it('rejects body on GET and fixedBody tools and calendar-only params on non-calendar tools', async () => {
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: true,
      });

      const getWithBody = await client.callTool({
        name: 'list-mail-messages',
        arguments: { body: { foo: 'bar' } },
      });
      expect(getWithBody.isError).toBe(true);
      expect(parseErrorText(getWithBody)).toMatchObject({
        error: 'unknown_parameter',
        tool: 'list-mail-messages',
        parameters: ['body'],
      });

      const fixedBodyExtra = await client.callTool({
        name: 'search-files',
        arguments: { queryString: 'roadmap', body: { requests: [] } },
      });
      expect(fixedBodyExtra.isError).toBe(true);
      expect(parseErrorText(fixedBodyExtra)).toMatchObject({
        error: 'unknown_parameter',
        tool: 'search-files',
        parameters: ['body'],
      });

      const mailWithTimezone = await client.callTool({
        name: 'list-mail-messages',
        arguments: { timezone: 'UTC' },
      });
      expect(mailWithTimezone.isError).toBe(true);
      expect(parseErrorText(mailWithTimezone)).toMatchObject({
        error: 'unknown_parameter',
        tool: 'list-mail-messages',
        parameters: ['timezone'],
      });

      expect(graphRequest).not.toHaveBeenCalled();
    });

    it('rejects unknown parameters on utility tools directly through MCP SDK validation', async () => {
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: true,
      });

      const result = await client.callTool({
        name: 'download-bytes',
        arguments: {
          target: '/me/photo/$value',
          unexpectedFlag: true,
        },
      });

      expect(result.isError).toBe(true);
      expect(graphRequest).not.toHaveBeenCalled();
    });

    it('never leaks parameter values or raw unknown parameter names to logs', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: true,
      });

      const unknownName = 'SENTINEL_STRICT_KEY_9012';
      const secretValue = 'Bearer super-secret-token-value-9012';
      const result = await client.callTool({
        name: 'list-mail-messages',
        arguments: { [unknownName]: secretValue },
      });

      expect(result.isError).toBe(true);
      expect(graphRequest).not.toHaveBeenCalled();
      const rawResponse = JSON.stringify(result);
      expect(rawResponse).toContain(unknownName);
      expect(rawResponse).not.toContain(secretValue);

      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('Refusing list-mail-messages');
      expect(logged).not.toContain(unknownName);
      expect(logged).not.toContain(secretValue);
    });
  });

  describe('environment variable fallback and override', () => {
    it.each(['true', '1'])(
      'activates strict mode when MS365_MCP_STRICT_PARAMS=%s and option is omitted',
      async (value) => {
        process.env.MS365_MCP_STRICT_PARAMS = value;
        const { client, graphRequest } = await connectMcp({
          orgMode: true,
          enabledTools: toolFilter,
        });

        const result = await client.callTool({
          name: 'list-mail-messages',
          arguments: { userId: 'colleague@example.com' },
        });

        expect(result.isError).toBe(true);
        expect(graphRequest).not.toHaveBeenCalled();
      }
    );

    it('allows explicit strictParams: false to override MS365_MCP_STRICT_PARAMS=true', async () => {
      process.env.MS365_MCP_STRICT_PARAMS = 'true';
      const { client, graphRequest } = await connectMcp({
        orgMode: true,
        enabledTools: toolFilter,
        strictParams: false,
      });

      const result = await client.callTool({
        name: 'list-mail-messages',
        arguments: { userId: 'colleague@example.com' },
      });

      expect(result.isError).toBeFalsy();
      expect(graphRequest).toHaveBeenCalledOnce();
    });
  });

  describe('discovery mode (--discovery and --eager-tools)', () => {
    it('enforces strict-params in execute-tool for Graph and utility tools, and on eager tools', async () => {
      const { client, graphRequest } = await connectMcp(
        {
          orgMode: true,
          enabledTools: toolFilter,
          eagerTools: ['get-calendar-view'],
          strictParams: true,
        },
        true
      );

      // 1. Eager Graph tool
      const eagerBad = await client.callTool({
        name: 'get-calendar-view',
        arguments: {
          startDateTime: '2026-01-01T00:00:00Z',
          endDateTime: '2026-01-02T00:00:00Z',
          userId: 'colleague@example.com',
        },
      });
      expect(eagerBad.isError).toBe(true);
      expect(parseErrorText(eagerBad)).toMatchObject({
        error: 'unknown_parameter',
        tool: 'get-calendar-view',
        parameters: ['userId'],
        suggestedTool: 'get-shared-calendar-view',
      });

      // 2. execute-tool with unknown param on Graph tool
      const execGraphBad = await client.callTool({
        name: 'execute-tool',
        arguments: {
          tool_name: 'list-mail-messages',
          parameters: { userId: 'colleague@example.com' },
        },
      });
      expect(execGraphBad.isError).toBe(true);
      expect(parseErrorText(execGraphBad)).toMatchObject({
        error: 'unknown_parameter',
        tool: 'list-mail-messages',
        parameters: ['userId'],
        suggestedTool: 'list-shared-mailbox-messages',
      });

      // 3. execute-tool with kebab-case path param still succeeds
      const execGraphOk = await client.callTool({
        name: 'execute-tool',
        arguments: {
          tool_name: 'get-mail-message',
          parameters: { 'message-id': 'msg-123', $select: 'id,subject' },
        },
      });
      expect(execGraphOk.isError).toBeFalsy();
      expect(graphRequest).toHaveBeenCalledTimes(1);
      expect(graphRequest.mock.calls[0][0]).toContain('/me/messages/msg-123');

      // 4. execute-tool with unknown param on utility tool
      const execUtilBad = await client.callTool({
        name: 'execute-tool',
        arguments: {
          tool_name: 'download-bytes',
          parameters: { target: '/me/photo/$value', userId: 'colleague@example.com' },
        },
      });
      expect(execUtilBad.isError).toBe(true);
      expect(parseErrorText(execUtilBad)).toMatchObject({
        error: 'unknown_parameter',
        tool: 'download-bytes',
        parameters: ['userId'],
      });
      expect(graphRequest).toHaveBeenCalledTimes(1);
    });
  });

  describe('missing path parameters in execute-tool (issue #906)', () => {
    const folderTool = 'list-shared-mailbox-folder-messages';

    it.each([
      ['a wrong name', 'get-mail-message', { id: 'msg-123' }, "'messageId'"],
      ['one of two', folderTool, { 'user-id': 'colleague@example.com' }, "'mailFolderId'"],
      ['no parameters', folderTool, {}, "'userId', 'mailFolderId'"],
    ])('refuses %s without calling Graph', async (_label, tool_name, parameters, missing) => {
      const { client, graphRequest } = await connectMcp(
        { orgMode: true, enabledTools: toolFilter },
        true
      );

      const result = await client.callTool({
        name: 'execute-tool',
        arguments: { tool_name, parameters },
      });

      expect(graphRequest).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(parseErrorText(result)).toEqual({
        error: 'invalid_path_parameter',
        message: `Missing path parameter(s) ${missing}. Check the tool schema for accepted parameters.`,
      });
    });

    it('still reports a wrong name as unknown in strict mode', async () => {
      const { client, graphRequest } = await connectMcp(
        { orgMode: true, enabledTools: toolFilter, strictParams: true },
        true
      );

      const result = await client.callTool({
        name: 'execute-tool',
        arguments: { tool_name: 'get-mail-message', parameters: { id: 'msg-123' } },
      });

      expect(graphRequest).not.toHaveBeenCalled();
      expect(parseErrorText(result)).toMatchObject({
        error: 'unknown_parameter',
        parameters: ['id'],
      });
    });
  });

  describe('MicrosoftGraphServer wiring across stdio and HTTP modes', () => {
    it.each([
      ['stdio', undefined],
      ['HTTP', '127.0.0.1:3000'],
    ] as const)('passes strictParams into registered tools in %s mode', async (_label, http) => {
      const { graphClient, graphRequest } = createMockGraphClient();
      const authManager = {
        isOAuthModeEnabled: () => true,
        getTokenForAccount: vi.fn(),
      } as unknown as AuthManager;

      for (const discovery of [false, true]) {
        const owner = new MicrosoftGraphServer(authManager, {
          http,
          orgMode: true,
          discovery,
          enabledTools: toolFilter,
          strictParams: true,
        });
        (owner as unknown as { graphClient: GraphClient }).graphClient = graphClient;
        const surface = (owner as unknown as { createMcpServer(): McpServer }).createMcpServer();
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await surface.connect(serverTransport);
        const client = new Client({ name: 'wiring-client', version: '1.0.0' });
        await client.connect(clientTransport);
        clients.push(client);

        const result = discovery
          ? await client.callTool({
              name: 'execute-tool',
              arguments: {
                tool_name: 'get-calendar-view',
                parameters: {
                  startDateTime: '2026-01-01T00:00:00Z',
                  endDateTime: '2026-01-02T00:00:00Z',
                  userId: 'colleague@example.com',
                },
              },
            })
          : await client.callTool({
              name: 'get-calendar-view',
              arguments: {
                startDateTime: '2026-01-01T00:00:00Z',
                endDateTime: '2026-01-02T00:00:00Z',
                userId: 'colleague@example.com',
              },
            });

        expect(result.isError).toBe(true);
        expect(parseErrorText(result)).toMatchObject({
          error: 'unknown_parameter',
          tool: 'get-calendar-view',
          parameters: ['userId'],
          suggestedTool: 'get-shared-calendar-view',
        });
      }

      expect(graphRequest).not.toHaveBeenCalled();
    });
  });
});

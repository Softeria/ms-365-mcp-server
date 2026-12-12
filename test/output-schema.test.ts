import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GraphClient from '../src/graph-client.js';
import { registerGraphTools } from '../src/graph-tools.js';
import { OUTPUT_SCHEMA_MAX_DEPTH } from '../src/lib/output-schema.js';

vi.mock('../src/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const auth = {
  getToken: vi.fn().mockResolvedValue('token'),
  getTokenForAccount: vi.fn().mockResolvedValue('token'),
  isOAuthModeEnabled: () => false,
  isMultiAccount: async () => false,
};

type JsonSchema = Record<string, unknown>;

/** A client connected to a server carrying just the named tools. */
async function connect(
  toolNames: string[],
  outputFormat: 'json' | 'toon' = 'json',
  orgMode = false
) {
  const graphClient = new GraphClient(
    auth as never,
    { clientId: 'c', tenantId: 't', cloudType: 'global' },
    outputFormat
  );
  const server = new McpServer({ name: 'output-schema-test', version: '1' });
  registerGraphTools(server, graphClient, {
    authManager: auth as never,
    enabledTools: `^(${toolNames.join('|')})$`,
    orgMode,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'typed-reader', version: '1' });
  await client.connect(b);
  const tools = (await client.listTools()).tools;
  return { client, server, tools, close: () => Promise.all([client.close(), server.close()]) };
}

/** A fresh Response per call: a body can only be read once. */
function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
}

function graphReturns(body: unknown) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(body));
}

/** The non-null branch of a nullable property, which every property here is. */
function notNull(node: unknown): JsonSchema {
  const schema = (node ?? {}) as JsonSchema;
  const branches = schema.anyOf as JsonSchema[] | undefined;
  return branches?.find((branch) => branch.type !== 'null') ?? schema;
}

/** Deepest level of nested `properties` in a JSON Schema, and every `$ref` it carries. */
function describeShape(node: unknown, depth = 0): { depth: number; refs: string[] } {
  if (!node || typeof node !== 'object') return { depth, refs: [] };
  let deepest = depth;
  const refs: string[] = [];
  for (const [key, value] of Object.entries(node as JsonSchema)) {
    if (key === '$ref' && typeof value === 'string') refs.push(value);
    const children =
      key === 'properties'
        ? Object.values(value as JsonSchema)
        : Array.isArray(value)
          ? value
          : [value];
    for (const child of children) {
      const found = describeShape(child, key === 'properties' ? depth + 1 : depth);
      deepest = Math.max(deepest, found.depth);
      refs.push(...found.refs);
    }
  }
  return { depth: deepest, refs };
}

const messagePage = {
  '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#users/messages',
  '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=x',
  value: [
    {
      id: 'AAMk',
      subject: null, // Graph nulls a property the spec types as a plain string
      receivedDateTime: '2026-01-02T03:04:05Z',
      from: { emailAddress: { name: 'A Sender', address: 'a@example.invalid' } },
      body: null, // ...and one the spec types as an object
      isRead: false,
      somethingGraphAddedLater: 42,
    },
  ],
};

describe('Graph tool output schemas', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.MS365_MCP_STRUCTURED_OUTPUT = 'true';
  });

  afterEach(() => {
    delete process.env.MS365_MCP_STRUCTURED_OUTPUT;
  });

  it("declares the operation's response schema for a read-only tool", async () => {
    const { tools, close } = await connect(['list-mail-messages']);
    const schema = tools[0].outputSchema as JsonSchema;
    const properties = schema.properties as Record<string, JsonSchema>;
    const items = notNull(notNull(properties.value).items);
    const message = (items.properties ?? {}) as Record<string, JsonSchema>;

    expect(schema.type).toBe('object');
    expect(Object.keys(properties)).toEqual(
      expect.arrayContaining(['value', '@odata.nextLink', '@odata.count'])
    );
    expect(Object.keys(message)).toEqual(expect.arrayContaining(['id', 'subject', 'from']));
    // Typed, not just named: a caller can read `subject` as a string off the schema
    expect(notNull(message.subject).type).toEqual(['string', 'null']);
    // ...and a complex property is an open object at the depth limit, kind kept
    expect(notNull(message.from)).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: true,
    });
    // Nothing is promised: $select, paging and excludeResponse all answer a subset
    expect(schema.required).toBeUndefined();
    expect(schema.additionalProperties).toBe(true);
    await close();
  });

  it('types every leaf as its bare type, with none of the checks the spec puts on it', async () => {
    const { tools, close } = await connect(['list-mail-messages', 'list-planner-task-messages']);
    const propertiesOf = (name: string) =>
      (tools.find((tool) => tool.name === name)!.outputSchema as JsonSchema).properties as Record<
        string,
        JsonSchema
      >;
    const message = (notNull(notNull(propertiesOf('list-mail-messages').value).items).properties ??
      {}) as Record<string, JsonSchema>;
    const planner = (notNull(notNull(propertiesOf('list-planner-task-messages').value).items)
      .properties ?? {}) as Record<string, JsonSchema>;

    // An enum: the names the spec lists are not what Graph sends (see the next test)
    expect(notNull(message.importance)).toEqual({ type: ['string', 'null'] });
    // An int, and a date-time the spec leaves undescribed - a described one was already bare
    expect(propertiesOf('list-mail-messages')['@odata.count']).toEqual({
      type: ['number', 'null'],
    });
    expect(notNull(planner.deletedDateTime)).toEqual({ type: ['string', 'null'] });
    await close();
  });

  it('validates a comma-joined flags enum, which the spec names no value for', async () => {
    // What a chatMessage update answers: the flags of verdictDetails joined into one
    // string, and in PascalCase - none of it a name the published enum lists
    const chatMessage = {
      id: '1',
      policyViolation: {
        verdictDetails: 'AllowFalsePositiveOverride, AllowOverrideWithoutJustification',
      },
    };
    graphReturns(chatMessage);
    const { client, close } = await connect(['get-chat-message'], 'json', true);

    const result = await client.callTool({
      name: 'get-chat-message',
      arguments: { chatId: '19:chat', chatMessageId: '1' },
    });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toEqual(chatMessage);
    await close();
  });

  it('answers the body as structuredContent, which the SDK validates against the schema', async () => {
    graphReturns(messagePage);
    const { client, close } = await connect(['list-mail-messages']);

    // The SDK refuses a result that misses the schema it advertised, so a green call is
    // itself the assertion that the body validates
    const result = await client.callTool({ name: 'list-mail-messages', arguments: { top: 1 } });

    // The client drops the OData annotations it does not forward, from both alike
    const { '@odata.context': _context, ...body } = messagePage;
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toEqual(body);
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual(body);
    await close();
  });

  it('validates the per-call result shapes: excludeResponse, includeHeaders, fetchAllPages', async () => {
    const page2 = { value: [{ id: 'second' }] };
    const fetchMock = graphReturns(messagePage);
    const { client, close } = await connect(['list-mail-messages']);

    // Only a success line, not the body: the schema promises nothing, so it still fits
    const excluded = await client.callTool({
      name: 'list-mail-messages',
      arguments: { excludeResponse: true },
    });
    expect(excluded.isError, JSON.stringify(excluded)).not.toBe(true);
    expect(excluded.structuredContent).toEqual({ success: true });

    // The body with an _etag grafted on, which unknown keys allow
    const withHeaders = await client.callTool({
      name: 'list-mail-messages',
      arguments: { includeHeaders: true },
    });
    expect(withHeaders.isError, JSON.stringify(withHeaders)).not.toBe(true);
    expect((withHeaders.structuredContent as Record<string, unknown>)._etag).toBe('no-etag-found');

    // Merged pages: one collection, nextLink dropped
    fetchMock.mockResolvedValueOnce(jsonResponse(messagePage));
    fetchMock.mockResolvedValueOnce(jsonResponse(page2));
    const merged = await client.callTool({
      name: 'list-mail-messages',
      arguments: { fetchAllPages: true },
    });
    expect(merged.isError, JSON.stringify(merged)).not.toBe(true);
    const body = merged.structuredContent as { value: unknown[]; '@odata.nextLink'?: string };
    expect(body.value).toHaveLength(2);
    expect(body['@odata.nextLink']).toBeUndefined();
    await close();
  });

  it('validates a $select-trimmed body against the same schema', async () => {
    graphReturns({ value: [{ id: 'AAMk', subject: 'kept' }] });
    const { client, close } = await connect(['list-mail-messages']);

    const result = await client.callTool({
      name: 'list-mail-messages',
      arguments: { select: 'id,subject' },
    });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toEqual({ value: [{ id: 'AAMk', subject: 'kept' }] });
    await close();
  });

  it('declares none where the result is not the Graph body', async () => {
    const { tools, close } = await connect([
      'get-mail-message-mime', // $value download, text/plain, blob output
      'send-mail', // a write
      'list-mail-messages',
    ]);

    const declared = tools.filter((tool) => tool.outputSchema !== undefined).map((t) => t.name);
    expect(declared).toEqual(['list-mail-messages']);
    await close();
  });

  it('stops at the depth limit and leaves no $ref behind', async () => {
    const { tools, close } = await connect(['get-sharepoint-site', 'list-mail-messages']);

    for (const tool of tools) {
      const shape = describeShape(tool.outputSchema);
      expect(shape.refs, tool.name).toEqual([]);
      expect(shape.depth, tool.name).toBeLessThanOrEqual(OUTPUT_SCHEMA_MAX_DEPTH);
    }
    await close();
  });

  it('turns a body the schema refuses into a tool error, which is why it promises little', async () => {
    // Graph would not send this, but the gate is real: the SDK refuses a result its own
    // output schema rejects, so the schema has to accept everything Graph does send.
    graphReturns({ value: 'not an array' });
    const { client, close } = await connect(['list-mail-messages']);

    const result = await client.callTool({ name: 'list-mail-messages', arguments: {} });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Output validation error');
    await close();
  });

  it('declares nothing under --toon, where the text block is not JSON', async () => {
    const { tools, close } = await connect(['list-mail-messages'], 'toon');
    expect(tools.map((tool) => tool.outputSchema)).toEqual([undefined]);
    await close();
  });

  it('declares nothing and answers no structuredContent when the flag is off', async () => {
    delete process.env.MS365_MCP_STRUCTURED_OUTPUT;
    graphReturns(messagePage);
    const { client, tools, close } = await connect(['list-mail-messages']);

    const result = await client.callTool({ name: 'list-mail-messages', arguments: {} });

    expect(tools.map((tool) => tool.outputSchema)).toEqual([undefined]);
    expect(result.structuredContent).toBeUndefined();
    await close();
  });
});

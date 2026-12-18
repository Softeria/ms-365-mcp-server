import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphClient } from '../src/graph-client.js';
import { registerDiscoveryTools } from '../src/graph-tools.js';

vi.mock('../src/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function schemaText(toolName: string): Promise<string> {
  const server = new McpServer({ name: 'compact-schema-test', version: '1' });
  registerDiscoveryTools(server, {} as GraphClient, {
    orgMode: true,
    httpMode: true,
    enabledTools: '^(list-mail-messages|get-upload-url)$',
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test-client', version: '1' });
  await client.connect(b);
  clients.push(client);
  const result = await client.callTool({
    name: 'get-tool-schema',
    arguments: { tool_name: toolName },
  });
  expect(result.isError).not.toBe(true);
  return (result.content as { type: string; text: string }[])[0].text;
}

describe('get-tool-schema returns compact JSON', () => {
  it.each(['list-mail-messages', 'get-upload-url'])('for %s', async (toolName) => {
    const text = await schemaText(toolName);

    expect(JSON.parse(text).name).toBe(toolName);
    expect(text).toBe(JSON.stringify(JSON.parse(text)));
  });
});

import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import endpoints from '../src/endpoints.json' with { type: 'json' };
import type { GraphClient } from '../src/graph-client.js';
import { registerGraphTools } from '../src/graph-tools.js';

vi.mock('../src/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const clients: Client[] = [];
afterEach(async () => {
  delete process.env.MS365_MCP_REQUIRE_CONFIRM;
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function connect() {
  const graphRequest = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: '{}' }] });
  const graph = { graphRequest } as unknown as GraphClient;
  const server = new McpServer({ name: 'destructive-hint-test', version: '1' });
  registerGraphTools(server, graph, {
    enabledTools: '^(send-mail|create-calendar-event|update-calendar-event|delete-mail-message)$',
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test-client', version: '1' });
  await client.connect(b);
  clients.push(client);
  return { client, graphRequest };
}

describe('destructive flag in endpoints.json', () => {
  it('sets destructiveHint false on flagged writes and leaves the others to the method', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(hints['send-mail']).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(hints['create-calendar-event']).toMatchObject({ destructiveHint: false });
    expect(hints['update-calendar-event']).toMatchObject({ destructiveHint: true });
    expect(hints['delete-mail-message']).toMatchObject({ destructiveHint: true });
  });

  it('keeps the confirm gate on flagged writes', async () => {
    process.env.MS365_MCP_REQUIRE_CONFIRM = 'true';
    const { client, graphRequest } = await connect();
    const result = await client.callTool({
      name: 'send-mail',
      arguments: { body: { message: { subject: 'x' } } },
    });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(JSON.parse(text)).toMatchObject({ error: 'confirmation_required' });
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it('is only set false, and only on POSTs', () => {
    const flagged = endpoints.filter((e) => 'destructive' in e);
    expect(flagged.length).toBeGreaterThan(0);
    for (const e of flagged) {
      expect([e.toolName, (e as { destructive?: boolean }).destructive]).toEqual([
        e.toolName,
        false,
      ]);
      expect([e.toolName, e.method]).toEqual([e.toolName, 'post']);
    }
  });
});

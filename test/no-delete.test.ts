import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import endpoints from '../src/endpoints.json' with { type: 'json' };
import { buildAllowedScopeDiagnostics, buildScopesFromEndpoints } from '../src/auth.js';
import type { GraphClient } from '../src/graph-client.js';
import {
  buildToolsRegistry,
  registerDiscoveryTools,
  registerGraphTools,
  type GraphToolRegistrationOptions,
} from '../src/graph-tools.js';
import { isOperationAllowed } from '../src/lib/destructive-ops.js';

vi.mock('../src/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function connect(options: GraphToolRegistrationOptions, discovery: boolean) {
  const graphRequest = vi
    .fn()
    .mockResolvedValue({ content: [{ type: 'text', text: '{"value":[]}' }] });
  const graph = { graphRequest } as unknown as GraphClient;
  const server = new McpServer({ name: 'no-delete-test', version: '1' });
  if (discovery) registerDiscoveryTools(server, graph, options);
  else registerGraphTools(server, graph, options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test-client', version: '1' });
  await client.connect(b);
  clients.push(client);
  return { client, graphRequest };
}

const mail =
  '^(list-mail-messages|delete-mail-message|delete-mail-message-skip-deleted-items|graph-batch)$';

describe('--no-delete', () => {
  it('drops every HTTP DELETE and $batch, and keeps the other writes', () => {
    const noDelete = { noDelete: true };
    expect(isOperationAllowed('delete', undefined, noDelete)).toBe(false);
    expect(isOperationAllowed('post', { pathPattern: '/$batch' }, noDelete)).toBe(false);
    for (const method of ['get', 'post', 'patch', 'put']) {
      expect(isOperationAllowed(method, { pathPattern: '/me/messages' }, noDelete)).toBe(true);
    }
    expect(isOperationAllowed('delete', undefined, {})).toBe(true);
  });

  it('removes the delete tools and graph-batch from the registry, nothing else', () => {
    const all = buildToolsRegistry(false, true);
    const noDelete = buildToolsRegistry({ noDelete: true }, true);
    const removed = [...all.keys()].filter((name) => !noDelete.has(name)).sort();
    const expected = endpoints
      .filter((e) => e.method === 'delete' || e.pathPattern === '/$batch')
      .map((e) => e.toolName)
      .filter((name) => all.has(name))
      .sort();
    expect(removed).toEqual(expected);
    expect(removed).toContain('graph-batch');
    expect(removed).toContain('delete-mail-message-skip-deleted-items');
    expect(removed).toContain('delete-sharepoint-list-item');
    // A move to Deleted Items, and POSTs that remove data, are not HTTP DELETEs
    expect(noDelete.has('delete-mail-message')).toBe(true);
    expect(noDelete.has('cancel-calendar-event')).toBe(true);
    expect(noDelete.has('move-mail-message')).toBe(true);
    // README names these as ways to still remove data
    for (const name of ['create-mail-rule', 'update-mail-rule', 'move-shared-mailbox-message']) {
      expect(noDelete.has(name)).toBe(true);
    }
  });

  it('combines with --read-only', () => {
    const readOnly = buildToolsRegistry(true, true);
    const both = buildToolsRegistry({ readOnly: true, noDelete: true }, true);
    expect([...both.keys()]).toEqual([...readOnly.keys()]);
  });

  // Channel.Delete.All is needed by delete-team-channel alone
  it('requests no scope that only the hidden tools need', () => {
    expect(buildScopesFromEndpoints(true)).toContain('Channel.Delete.All');
    const scopes = buildScopesFromEndpoints(true, undefined, false, true);
    expect(scopes).not.toContain('Channel.Delete.All');
    expect(scopes).toContain('Channel.Create');
    const listed = buildAllowedScopeDiagnostics({ orgMode: true, noDelete: true });
    expect(listed.effectivePermissions).not.toContain('Channel.Delete.All');
  });

  it('keeps the hidden tools out of normal registration', async () => {
    const { client } = await connect({ enabledTools: mail, noDelete: true }, false);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
      'delete-mail-message',
      'list-mail-messages',
    ]);
  });

  it('keeps the hidden tools out of discovery, execute-tool and eager tools', async () => {
    const { client, graphRequest } = await connect(
      { enabledTools: mail, noDelete: true, eagerTools: ['graph-batch'] },
      true
    );
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('graph-batch');

    for (const name of ['delete-mail-message-skip-deleted-items', 'graph-batch']) {
      const schema = await client.callTool({
        name: 'get-tool-schema',
        arguments: { tool_name: name },
      });
      expect(JSON.stringify(schema)).toContain('not found');
      const run = await client.callTool({
        name: 'execute-tool',
        arguments: { tool_name: name, parameters: { 'message-id': 'x', confirm: true } },
      });
      expect(JSON.stringify(run)).toContain('Tool not found');
    }
    expect(graphRequest).not.toHaveBeenCalled();

    const search = await client.callTool({
      name: 'search-tools',
      arguments: { query: 'delete mail message' },
    });
    const found = JSON.parse((search.content as Array<{ text: string }>)[0].text).tools.map(
      (t: { name: string }) => t.name
    );
    expect(found).toContain('delete-mail-message');
    expect(found).not.toContain('delete-mail-message-skip-deleted-items');
  });
});

import { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import type { ZodTypeAny } from 'zod';
import type { GraphClient } from '../src/graph-client.js';
import { applyInferredAttachmentODataType, registerGraphTools } from '../src/graph-tools.js';
import { serveToolInputSchema } from '../src/lib/body-schema-budget.js';

const { api } = await import('../src/generated/client.js');

const ATTACHMENT_TOOLS = [
  'add-mail-attachment',
  'add-shared-mailbox-attachment',
  'add-calendar-event-attachment',
] as const;

function getGeneratedBodySchema(toolName: string): ZodTypeAny {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const endpoint = (api as any).endpoints.find((e: any) => e.alias === toolName);
  if (!endpoint) throw new Error(`${toolName} not found in generated client`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return endpoint.parameters.find((p: any) => p.name === 'body').schema;
}

function getServedInputSchema(toolName: string): Record<string, unknown> {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- registerTool() has many overloads
  const spy = vi.spyOn(server, 'registerTool').mockImplementation((() => {}) as any);
  registerGraphTools(server, {} as GraphClient, { orgMode: true });
  const call = spy.mock.calls.find((c) => c[0] === toolName);
  if (!call) throw new Error(`${toolName} was not registered`);
  const shape = (call[1] as { inputSchema: { shape: Record<string, ZodTypeAny> } }).inputSchema
    .shape;
  return serveToolInputSchema(shape);
}

describe.each(ATTACHMENT_TOOLS)('%s body schema', (toolName) => {
  it('serves a flat, small input schema declaring fileAttachment properties', () => {
    const schema = getServedInputSchema(toolName);
    const text = JSON.stringify(schema);
    expect(text).not.toContain('$defs');
    expect(text).not.toContain('$ref');
    expect(text.length).toBeLessThan(4096);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = (schema as any).properties.body;
    expect(body.required).toEqual(['name']);
    expect(Object.keys(body.properties)).toEqual(
      expect.arrayContaining([
        '@odata.type',
        'name',
        'contentBytes',
        'contentType',
        'isInline',
        'contentId',
        'size',
      ])
    );
  });

  it('preserves fileAttachment fields including @odata.type, contentBytes, and contentId', () => {
    const payload = {
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'logo.png',
      contentType: 'image/png',
      isInline: true,
      contentId: 'company-logo',
      contentBytes: 'AAAA',
    };
    const result = getGeneratedBodySchema(toolName).safeParse(payload);
    expect(result.success).toBe(true);
    expect(result.data).toEqual(payload);
  });

  it('requires name and rejects empty payloads', () => {
    expect(getGeneratedBodySchema(toolName).safeParse({ contentBytes: 'AAAA' }).success).toBe(
      false
    );
  });
});

describe('applyInferredAttachmentODataType', () => {
  it('infers #microsoft.graph.fileAttachment when @odata.type is omitted with contentBytes', () => {
    expect(
      applyInferredAttachmentODataType({
        name: 'logo.png',
        contentType: 'image/png',
        contentBytes: 'AAAA',
        isInline: true,
        contentId: 'company-logo',
      })
    ).toEqual({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'logo.png',
      contentType: 'image/png',
      contentBytes: 'AAAA',
      isInline: true,
      contentId: 'company-logo',
    });
  });

  it('infers itemAttachment and referenceAttachment when matching fields are present', () => {
    expect(
      applyInferredAttachmentODataType({ name: 'msg', item: { subject: 'Hi' } })
    ).toMatchObject({ '@odata.type': '#microsoft.graph.itemAttachment' });

    expect(
      applyInferredAttachmentODataType({
        name: 'doc',
        sourceUrl: 'https://contoso.sharepoint.com/doc.pdf',
      })
    ).toMatchObject({ '@odata.type': '#microsoft.graph.referenceAttachment' });
  });

  it('preserves caller-supplied @odata.type without overwriting it', () => {
    const body = {
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'a.txt',
      contentBytes: 'QQ==',
    };
    expect(applyInferredAttachmentODataType(body)).toBe(body);
  });
});

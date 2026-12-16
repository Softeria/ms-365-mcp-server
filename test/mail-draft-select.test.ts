import { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { GraphClient } from '../src/graph-client.js';
import { buildToolsRegistry, registerGraphTools } from '../src/graph-tools.js';
import { describeToolSchema } from '../src/lib/tool-schema.js';

// The reply and forward drafts return the created message with the whole quoted thread,
// which overflowed client tool-result limits (#877). Their result is trimmed to a short
// default, and every message-returning draft tool takes select, which Microsoft's spec
// leaves out.
const DEFAULT =
  'id,internetMessageId,webLink,subject,from,toRecipients,ccRecipients,bccRecipients,replyTo,bodyPreview,isDraft,changeKey';
const DEFAULTED: Record<string, Record<string, unknown>> = {
  'create-reply-draft': { messageId: 'm1' },
  'create-reply-all-draft': { messageId: 'm1' },
  'create-forward-draft': { messageId: 'm1' },
  'create-shared-mailbox-reply-draft': { userId: 'u1', messageId: 'm1' },
  'create-shared-mailbox-reply-all-draft': { userId: 'u1', messageId: 'm1' },
  'create-shared-mailbox-forward-draft': { userId: 'u1', messageId: 'm1' },
};
const SELECT_ONLY: Record<string, Record<string, unknown>> = {
  'create-draft-email': { body: { subject: 's' } },
  'create-shared-mailbox-draft': { userId: 'u1', body: { subject: 's' } },
  'update-mail-message': { messageId: 'm1', body: { isRead: true } },
  'update-shared-mailbox-message': { userId: 'u1', messageId: 'm1', body: { isRead: true } },
};

const DRAFT = {
  id: 'd1',
  internetMessageId: '<d1@contoso.com>',
  webLink: 'https://outlook.office365.com/owa/?ItemID=d1',
  subject: 'RE: hi',
  from: { emailAddress: { address: 'me@contoso.com' } },
  toRecipients: [{ emailAddress: { address: 'a@contoso.com' } }],
  ccRecipients: [],
  bccRecipients: [],
  replyTo: [],
  bodyPreview: 'Thanks!',
  isDraft: true,
  changeKey: 'ck1',
  conversationId: 'c1',
  body: { contentType: 'html', content: '<p>Thanks!</p><p>quoted thread</p>' },
};

function setup() {
  const server = new McpServer({ name: 't', version: '1' });
  const paths: string[] = [];
  const options: Array<Record<string, unknown>> = [];
  const graphClient = {
    graphRequest: vi.fn(async (path: string, opts: Record<string, unknown>) => {
      paths.push(path);
      options.push(opts);
      return { content: [{ type: 'text', text: JSON.stringify(DRAFT) }] };
    }),
    serialize: (value: unknown) => JSON.stringify(value),
  } as unknown as GraphClient;
  const handlers = new Map<string, (p: Record<string, unknown>) => Promise<unknown>>();
  const shapes = new Map<string, Record<string, z.ZodTypeAny>>();
  vi.spyOn(server, 'registerTool').mockImplementation(((
    name: string,
    cfg: { inputSchema: z.AnyZodObject },
    h: never
  ) => {
    handlers.set(name, h);
    shapes.set(name, cfg.inputSchema.shape as Record<string, z.ZodTypeAny>);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- registerTool() has many overloads
  }) as any);
  registerGraphTools(server, graphClient, { orgMode: true });
  return { handlers, shapes, paths, options };
}

function selectDescription(toolName: string): string | undefined {
  const entry = buildToolsRegistry(false, true).get(toolName)!;
  return describeToolSchema(entry.tool, entry.config).parameters.find((p) => p.name === 'select')
    ?.description;
}

function sentSelect(path: string): string | null {
  return new URL(path, 'https://graph.microsoft.com').searchParams.get('$select');
}

function resultBody(result: unknown): Record<string, unknown> {
  const text = (result as { content: Array<{ text: string }> }).content[0].text;
  return JSON.parse(text);
}

describe('select on draft and message update tools (#877)', () => {
  for (const toolName of [...Object.keys(DEFAULTED), ...Object.keys(SELECT_ONLY)]) {
    it(`${toolName} takes select`, () => {
      const schema = setup().shapes.get(toolName)?.select;
      expect(schema, `${toolName} has no select`).toBeDefined();
      expect(schema!.safeParse(undefined).success).toBe(true);
      expect(schema!.safeParse('id,webLink').success).toBe(true);
      expect(schema!.safeParse(['id', 'webLink']).success).toBe(true);
    });
  }

  for (const [toolName, args] of Object.entries(DEFAULTED)) {
    it(`${toolName} trims to the default without sending it`, async () => {
      const { handlers, paths } = setup();
      const result = await handlers.get(toolName)!(args);
      expect(sentSelect(paths[0])).toBeNull();
      expect(Object.keys(resultBody(result)).sort()).toEqual(DEFAULT.split(',').sort());
    });

    it(`${toolName} treats a select naming no field as none`, async () => {
      for (const select of [' ', ',', [' '], []]) {
        const { handlers, paths } = setup();
        const result = await handlers.get(toolName)!({ ...args, select });
        expect(sentSelect(paths[0]), JSON.stringify(select)).toBeNull();
        expect(resultBody(result)).not.toHaveProperty('body');
      }
    });

    it(`${toolName} uses the caller's select in place of the default`, async () => {
      const { handlers, paths } = setup();
      const result = await handlers.get(toolName)!({ ...args, select: ['id', 'body'] });
      expect(sentSelect(paths[0])).toBe('id,body');
      expect(Object.keys(resultBody(result)).sort()).toEqual(['body', 'id']);
    });

    it(`${toolName} skips the default with excludeResponse`, async () => {
      const { handlers, paths, options } = setup();
      await handlers.get(toolName)!({ ...args, excludeResponse: true });
      expect(sentSelect(paths[0])).toBeNull();
      expect(options[0]).toMatchObject({ excludeResponse: true });
      expect(options[0]).not.toHaveProperty('forceJsonOutput');
    });

    it(`${toolName} names the default in discovery mode`, () => {
      expect(selectDescription(toolName)).toContain(`Defaults to ${DEFAULT}`);
    });
  }

  for (const [toolName, args] of Object.entries(SELECT_ONLY)) {
    it(`${toolName} has no default and returns the full message`, async () => {
      const { handlers, paths } = setup();
      const result = await handlers.get(toolName)!(args);
      expect(sentSelect(paths[0])).toBeNull();
      expect(resultBody(result)).toHaveProperty('body');
      expect(selectDescription(toolName)).not.toContain('Defaults to');
    });

    it(`${toolName} sends no empty select`, async () => {
      for (const select of [[], ' ', ',']) {
        const { handlers, paths } = setup();
        await handlers.get(toolName)!({ ...args, select });
        expect(sentSelect(paths[0]), JSON.stringify(select)).toBeNull();
      }
    });

    // Only blanks and commas count as none, so Graph still rejects a malformed select
    it(`${toolName} sends a select it can't parse on to Graph`, async () => {
      const { handlers, paths } = setup();
      await handlers.get(toolName)!({ ...args, select: '/subject' });
      expect(sentSelect(paths[0])).toBe('/subject');
    });

    it(`${toolName} sends and trims to the caller's select`, async () => {
      const { handlers, paths } = setup();
      const result = await handlers.get(toolName)!({ ...args, select: 'id,subject' });
      expect(sentSelect(paths[0])).toBe('id,subject');
      expect(Object.keys(resultBody(result)).sort()).toEqual(['id', 'subject']);
    });
  }
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { GraphClient } from '../src/graph-client.js';
import {
  buildToolsRegistry,
  registerDiscoveryTools,
  registerGraphTools,
  UTILITY_TOOLS,
} from '../src/graph-tools.js';
import { describeToolSchema } from '../src/lib/tool-schema.js';

vi.mock('../src/logger.js', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

// Real endpoints.json and the real generated client: these pin which tools get each
// per-tool behavior, whatever the code reads it from.

type ToolHandler = (
  params: Record<string, unknown>
) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

const U1 = '11111111-2222-3333-4444-555555555555';
const shorthandBody = {
  body: { contentType: 'html', content: `Hi <at user-id="${U1}">Jane</at>` },
};

describe('per-tool behavior on the real tool surface', () => {
  let server: {
    registerTool: ReturnType<typeof vi.fn>;
    server: object;
  };
  let graphClient: GraphClient;

  beforeEach(() => {
    vi.stubEnv('MS365_MCP_REQUIRE_CONFIRM', 'false');
    server = { registerTool: vi.fn(), server: {} };
    graphClient = {
      graphRequest: vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: JSON.stringify({ id: 'm1' }) }],
      }),
      serialize: vi.fn((value) => JSON.stringify(value)),
    } as unknown as GraphClient;
    registerGraphTools(server, graphClient, { orgMode: true });
  });

  afterEach(() => vi.unstubAllEnvs());

  function registered(name: string) {
    const call = server.registerTool.mock.calls.find((c: unknown[]) => c[0] === name);
    expect(call, `tool ${name} should be registered`).toBeDefined();
    const { inputSchema } = call![1] as { inputSchema: z.ZodObject };
    return {
      inputSchema,
      shape: inputSchema.shape as Record<string, unknown>,
      handler: call![call!.length - 1] as ToolHandler,
    };
  }

  function sentBody() {
    const [, options] = vi.mocked(graphClient.graphRequest).mock.calls[0];
    return JSON.parse(options!.body as string);
  }

  it('offers the member name filter on exactly the team and chat member tools', () => {
    // Utility tools register through registerTool too; get-upload-url has its own name param.
    const utilityNames = new Set(UTILITY_TOOLS.map((t) => t.name));
    const withName = server.registerTool.mock.calls
      .filter((c: unknown[]) => !utilityNames.has(c[0] as string))
      .filter(
        (c: unknown[]) => 'name' in (c[1] as { inputSchema: { shape: object } }).inputSchema.shape
      )
      .map((c: unknown[]) => c[0])
      .sort();
    expect(withName).toEqual(['list-chat-members', 'list-team-members']);
  });

  it('shows the member name filter in discovery mode too', () => {
    const withName = [...buildToolsRegistry(false, true)]
      .filter(([, entry]) =>
        describeToolSchema(entry.tool, entry.config).parameters.some((p) => p.name === 'name')
      )
      .map(([name]) => name)
      .sort();
    expect(withName).toEqual(['list-chat-members', 'list-team-members']);
  });

  const DELTA_TOKEN_TOOLS = [
    'get-drive-delta',
    'get-sharepoint-sites-delta',
    'list-calendar-events-delta',
    'list-calendar-view-delta',
    'list-mail-folder-messages-delta',
    'list-sharepoint-site-list-items-delta',
    'list-todo-task-lists-delta',
  ];

  it('offers the delta token param on exactly the delta tools', () => {
    const withToken = server.registerTool.mock.calls
      .filter(
        (c: unknown[]) => 'token' in (c[1] as { inputSchema: { shape: object } }).inputSchema.shape
      )
      .map((c: unknown[]) => c[0])
      .sort();
    expect(withToken).toEqual(DELTA_TOKEN_TOOLS);
  });

  it('shows the delta token param in discovery mode too', () => {
    const withToken = [...buildToolsRegistry(false, true)]
      .filter(([, entry]) =>
        describeToolSchema(entry.tool, entry.config).parameters.some((p) => p.name === 'token')
      )
      .map(([name]) => name)
      .sort();
    expect(withToken).toEqual(DELTA_TOKEN_TOOLS);
  });

  it('resumes list-sharepoint-site-list-items-delta from a deltaLink with token=', async () => {
    await registered('list-sharepoint-site-list-items-delta').handler({
      siteId: 's1',
      listId: 'l1',
      token: 'https://graph.microsoft.com/v1.0/sites/s1/lists/l1/items/delta?token=tok1',
    });
    const [path] = vi.mocked(graphClient.graphRequest).mock.calls[0];
    expect(path).toContain('/sites/s1/lists/l1/items/delta()?token=tok1');
  });

  // Links as Graph returns them (#907)
  describe.each([
    [
      'list-mail-folder-messages-delta',
      { mailFolderId: 'inbox' },
      "/me/mailFolders('inbox')/messages/delta",
    ],
    ['list-calendar-view-delta', {}, '/me/calendarView/delta'],
    ['list-calendar-events-delta', {}, '/me/events/delta'],
    ['list-todo-task-lists-delta', {}, '/me/todo/lists/delta()'],
  ] as Array<[string, Record<string, string>, string]>)('%s', (name, pathArgs, linkPath) => {
    const link = `https://graph.microsoft.com/v1.0${linkPath}?$deltatoken=st-1_a.b`;

    it.each([
      ['the whole deltaLink', link],
      ['the bare token', 'st-1_a.b'],
    ])('resumes from %s alone, without the dates of the first sync', async (_label, token) => {
      const { inputSchema, handler } = registered(name);
      await handler(inputSchema.parse({ ...pathArgs, token }));
      const [path] = vi.mocked(graphClient.graphRequest).mock.calls[0];
      expect(path.split('?')[1]).toBe('$deltatoken=st-1_a.b');
    });

    it('needs no more than that in discovery mode either', async () => {
      const { tool, config } = buildToolsRegistry(false, true).get(name)!;
      const required = describeToolSchema(tool, config).parameters.filter((p) => p.required);
      expect(required.map((p) => p.name)).toEqual(Object.keys(pathArgs));

      registerDiscoveryTools(server, graphClient, { orgMode: true });
      const { handler } = registered('execute-tool');
      await handler({ tool_name: name, parameters: { ...pathArgs, token: link } });
      const [path] = vi.mocked(graphClient.graphRequest).mock.calls[0];
      expect(path.split('?')[1]).toBe('$deltatoken=st-1_a.b');
    });

    it('refuses latest, which Graph answers with a full sync', async () => {
      const result = await registered(name).handler({ ...pathArgs, token: 'latest' });
      expect(JSON.parse(result.content[0].text).error).toBe('invalid_delta_token');
      expect(graphClient.graphRequest).not.toHaveBeenCalled();
    });

    it('has the skiptoken its token error sends a next-page link to', () => {
      expect(Object.keys(registered(name).shape)).toContain('skiptoken');
    });

    it('answers $deltatoken, the name in the link, with the name it goes by here', async () => {
      const result = await registered(name).handler({ ...pathArgs, $deltatoken: 'st-1_a.b' });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.error).toBe('invalid_query_parameter');
      expect(payload.supported).toContain('token');
    });
  });

  it('sets the page size of list-mail-folder-messages-delta without $top', async () => {
    await registered('list-mail-folder-messages-delta').handler({ mailFolderId: 'inbox', top: 5 });
    await registered('get-drive-delta').handler({ driveId: 'd1', driveItemId: 'i1', top: 5 });
    const [mail, drive] = vi.mocked(graphClient.graphRequest).mock.calls;
    expect(mail[0]).not.toContain('$top');
    expect(mail[1]?.headers?.Prefer).toContain('odata.maxpagesize=5');
    // On OneDrive $top is a page size already
    expect(drive[0]).toContain('$top=5');
    expect(drive[1]?.headers?.Prefer ?? '').not.toContain('maxpagesize');
  });

  it.each([
    ['search', '"invoice"'],
    ['skip', 5],
    ['count', true],
  ])('refuses %s on the mail delta tool, where Graph ignores it', async (param, value) => {
    const { shape, handler } = registered('list-mail-folder-messages-delta');
    expect(Object.keys(shape)).not.toContain(param);
    const result = await handler({ mailFolderId: 'inbox', [param]: value });
    expect(JSON.parse(result.content[0].text).error).toBe('invalid_query_parameter');
    expect(graphClient.graphRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['send-channel-message', { teamId: 't1', channelId: 'c1' }],
    ['reply-to-channel-message', { teamId: 't1', channelId: 'c1', chatMessageId: 'm0' }],
    ['update-channel-message', { teamId: 't1', channelId: 'c1', chatMessageId: 'm0' }],
    [
      'update-channel-message-reply',
      { teamId: 't1', channelId: 'c1', chatMessageId: 'm0', chatMessageId1: 'r0' },
    ],
    ['send-chat-message', { chatId: 'c1' }],
    ['update-chat-message', { chatId: 'c1', chatMessageId: 'm0' }],
  ])('rewrites the <at user-id> mention shorthand on %s', async (name, pathParams) => {
    const result = await registered(name).handler({
      ...pathParams,
      body: shorthandBody,
      confirm: true,
    });
    expect(result.isError).not.toBe(true);
    const sent = sentBody();
    expect(sent.body.content).toBe('Hi <at id="0">Jane</at>');
    expect(sent.mentions).toEqual([
      {
        id: 0,
        mentionText: 'Jane',
        mentioned: { user: { id: U1, displayName: 'Jane', userIdentityType: 'aadUser' } },
      },
    ]);
  });

  it.each(['create-draft-email', 'create-calendar-event'])(
    'leaves the shorthand alone on %s, which is not a Teams message tool',
    async (name) => {
      await registered(name).handler({ body: shorthandBody, confirm: true });
      expect(sentBody().body.content).toBe(shorthandBody.body.content);
      expect(sentBody().mentions).toBeUndefined();
    }
  );

  it('filters list-team-members by name and keeps name out of the Graph request', async () => {
    vi.mocked(graphClient.graphRequest).mockResolvedValueOnce({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            value: [
              { id: '1', displayName: 'Jane Doe', email: 'jane@contoso.com' },
              { id: '2', displayName: 'John Smith', email: 'john@contoso.com' },
            ],
          }),
        },
      ],
    });
    const result = await registered('list-team-members').handler({ teamId: 't1', name: 'jane' });
    expect(JSON.parse(result.content[0].text).value.map((m: { id: string }) => m.id)).toEqual([
      '1',
    ]);
    expect(vi.mocked(graphClient.graphRequest).mock.calls[0][0]).not.toContain('name');
  });

  it('rejects a list-chats page above its $top cap before calling Graph', async () => {
    const result = await registered('list-chats').handler({ top: 51 });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error).toBe('invalid_query_parameter');
    expect(graphClient.graphRequest).not.toHaveBeenCalled();

    await registered('list-chats').handler({ top: 50 });
    expect(graphClient.graphRequest).toHaveBeenCalledOnce();
  });

  it('rejects unsupported list-chats count without calling Graph and preserves pagination', async () => {
    const chats = registered('list-chats');
    expect(chats.shape).not.toHaveProperty('count');
    const entry = buildToolsRegistry(false, true).get('list-chats')!;
    expect(
      describeToolSchema(entry.tool, entry.config).parameters.map((p) => p.name)
    ).not.toContain('count');

    const result = await chats.handler({ count: true });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error: 'invalid_query_parameter',
      parameter: '$count',
    });
    expect(graphClient.graphRequest).not.toHaveBeenCalled();

    await chats.handler({ top: 50, skiptoken: 'next-page' });
    const url = vi.mocked(graphClient.graphRequest).mock.calls[0][0];
    expect(url).toContain('$top=50');
    expect(url).toContain('$skiptoken=next-page');
  });

  it('names the query options a tool supports when it rejects one', async () => {
    const result = await registered('list-channel-messages').handler({
      teamId: 't1',
      channelId: 'c1',
      select: 'id',
    });
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error: 'invalid_query_parameter',
      parameter: '$select',
      supported: ['$top', '$expand', '$skiptoken'],
    });
  });

  // Graph's own limits: GET /teams/{id}/channels takes $filter and $select only,
  // GET /teams/{id}/members $filter, $select and $top. Graph answers others with a 400.
  it.each([
    ['list-team-channels', { teamId: 't1', top: 20 }, '$top', ['$filter', '$select']],
    [
      'list-team-members',
      { teamId: 't1', search: 'jane' },
      '$search',
      ['$top', '$filter', '$select', '$skiptoken'],
    ],
  ])(
    'refuses %s options Graph does not support, naming the ones it does',
    async (name, args, parameter, supported) => {
      const result = await registered(name).handler(args);
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        error: 'invalid_query_parameter',
        parameter,
        supported,
      });
      expect(graphClient.graphRequest).not.toHaveBeenCalled();
    }
  );

  it('sends the options list-team-members supports to Graph', async () => {
    await registered('list-team-members').handler({
      teamId: 't1',
      top: 5,
      select: 'id,displayName',
    });
    const url = vi.mocked(graphClient.graphRequest).mock.calls[0][0];
    const sent = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    expect(sent.get('$top')).toBe('5');
    expect(sent.get('$select')).toBe('id,displayName');
  });

  it('names plain query params without $ in the hint, and accepts them as named', async () => {
    const viewDelta = registered('list-calendar-view-delta').handler;
    const result = await viewDelta({ select: 'id' });
    const { supported } = JSON.parse(result.content[0].text);
    expect(supported).toEqual(['startDateTime', 'endDateTime', '$skiptoken', 'token']);

    // The names exactly as the hint gave them must reach Graph
    await viewDelta({
      [supported[0]]: '2026-01-01T00:00:00Z',
      [supported[1]]: '2026-01-08T00:00:00Z',
      [supported[2]]: 'next-page',
    });
    const url = vi.mocked(graphClient.graphRequest).mock.calls[0][0];
    const sent = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    expect([...sent.keys()].sort()).toEqual(['$skiptoken', 'endDateTime', 'startDateTime']);
    expect(sent.get('startDateTime')).toBe('2026-01-01T00:00:00Z');
  });

  // Graph gets the spec's name, so an option declared in extraQueryParams keeps its $
  it.each([
    ['create-draft-email', { body: { subject: 's' } }],
    [
      'get-excel-used-range',
      { driveId: 'd', driveItemId: 'i', workbookWorksheetId: 'w' } as Record<string, unknown>,
    ],
  ])('sends select on %s as $select', async (name, args) => {
    await registered(name).handler({ ...args, select: 'id' });
    const url = vi.mocked(graphClient.graphRequest).mock.calls[0][0];
    expect(new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('$select')).toBe('id');
  });

  it('refuses an OData option the spec leaves out of a tool, by its spec name', async () => {
    const result = await registered('get-mail-message-mime').handler({ messageId: 'm', top: 5 });
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error: 'invalid_query_parameter',
      parameter: '$top',
    });
    expect(graphClient.graphRequest).not.toHaveBeenCalled();
  });

  it('refuses skiptoken on a tool that does not page', async () => {
    const result = await registered('get-mail-message-mime').handler({
      messageId: 'm',
      skiptoken: 'next',
    });
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error: 'invalid_query_parameter',
      parameter: '$skiptoken',
    });
    expect(graphClient.graphRequest).not.toHaveBeenCalled();
  });

  it('treats an empty OData option the tool lacks as unset', async () => {
    await registered('get-mail-message-mime').handler({ messageId: 'm', top: '' });
    const url = vi.mocked(graphClient.graphRequest).mock.calls[0][0];
    expect(url).not.toContain('top');
  });

  it('matches a plain query param in any case and sends the spec name', async () => {
    await registered('list-calendar-view-delta').handler({
      startdatetime: '2026-01-01T00:00:00Z',
      ENDDATETIME: '2026-01-08T00:00:00Z',
    });
    const url = vi.mocked(graphClient.graphRequest).mock.calls[0][0];
    const sent = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    expect([...sent.keys()].sort()).toEqual(['endDateTime', 'startDateTime']);
  });

  it('refuses a double $ instead of taking it for an OData option', async () => {
    const result = await registered('list-chats').handler({ $$top: 5 });
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error: 'invalid_query_parameter',
      parameter: '$$top',
    });
    expect(graphClient.graphRequest).not.toHaveBeenCalled();
  });

  // No spec declares $format, so it is refused under the name the caller gave
  it.each(['$format', '$Format'])('refuses %s, a $ option no spec declares', async (name) => {
    const result = await registered('get-meeting-transcript-content').handler({
      onlineMeetingId: 'm',
      callTranscriptId: 't',
      [name]: 'text/vtt',
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error: 'invalid_query_parameter',
      parameter: name,
    });
    expect(graphClient.graphRequest).not.toHaveBeenCalled();
  });

  it('treats an empty $ option no spec declares as unset', async () => {
    await registered('get-meeting-transcript-content').handler({
      onlineMeetingId: 'm',
      callTranscriptId: 't',
      $format: '',
    });
    const url = vi.mocked(graphClient.graphRequest).mock.calls[0][0];
    expect(url).not.toContain('format');
  });

  it('rejects $select on list-todo-tasks before calling Graph, and still sends $orderby', async () => {
    const tasks = registered('list-todo-tasks').handler;
    const result = await tasks({ todoTaskListId: 'l1', select: 'id,title' });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error: 'invalid_query_parameter',
      parameter: '$select',
    });
    expect(graphClient.graphRequest).not.toHaveBeenCalled();

    await tasks({ todoTaskListId: 'l1', orderby: 'createdDateTime desc' });
    expect(vi.mocked(graphClient.graphRequest).mock.calls[0][0]).toContain(
      '$orderby=createdDateTime'
    );
  });

  it('surfaces If-Match for the SharePoint list item update in registration and discovery', () => {
    const shape = registered('update-sharepoint-list-item').shape;
    expect(Object.keys(shape).find((name) => name.toLowerCase() === 'if-match')).toBeDefined();
    expect(registered('list-mail-messages').shape['If-Match']).toBeUndefined();

    const entry = buildToolsRegistry(false, true).get('update-sharepoint-list-item');
    expect(entry).toBeDefined();
    const discovered = describeToolSchema(entry!.tool, entry!.config).parameters.find(
      (param) => param.name.toLowerCase() === 'if-match'
    );
    expect(discovered).toMatchObject({ in: 'Header', required: false, schema: { type: 'string' } });
  });

  it('forwards the SharePoint list item ETag as an If-Match request header', async () => {
    await registered('update-sharepoint-list-item').handler({
      siteId: 'site-1',
      listId: 'list-1',
      listItemId: 'item-1',
      body: { fields: { Title: 'Updated' } },
      'If-Match': '"item-etag,1"',
      confirm: true,
    });

    const [, options] = vi.mocked(graphClient.graphRequest).mock.calls[0];
    expect(options?.headers).toMatchObject({ 'If-Match': '"item-etag,1"' });
  });

  it.each(['upload-file-content', 'create-upload-session', 'move-rename-onedrive-item'])(
    'surfaces If-Match for %s in registration and discovery',
    (toolName) => {
      expect(
        Object.keys(registered(toolName).shape).find((name) => name.toLowerCase() === 'if-match')
      ).toBeDefined();

      const entry = buildToolsRegistry(false, true).get(toolName);
      expect(entry).toBeDefined();
      const discovered = describeToolSchema(entry!.tool, entry!.config).parameters.find(
        (param) => param.name.toLowerCase() === 'if-match'
      );
      expect(discovered).toMatchObject({
        in: 'Header',
        required: false,
        schema: { type: 'string' },
      });
    }
  );

  it('forwards the file ETag as an If-Match header on a base64 file upload', async () => {
    await registered('upload-file-content').handler({
      driveId: 'drive-1',
      driveItemId: 'root:/docs/a.txt:',
      body: Buffer.from('hello').toString('base64'),
      'If-Match': '"file-etag,3"',
      confirm: true,
    });

    const [, options] = vi.mocked(graphClient.graphRequest).mock.calls[0];
    expect(options?.headers).toMatchObject({
      'If-Match': '"file-etag,3"',
      'Content-Type': 'application/octet-stream',
    });
    expect(Buffer.isBuffer(options?.body)).toBe(true);
  });

  it('forwards the file ETag as an If-Match header when creating an upload session', async () => {
    await registered('create-upload-session').handler({
      driveId: 'drive-1',
      driveItemId: 'root:/docs/a.txt:',
      body: { item: { '@microsoft.graph.conflictBehavior': 'replace' } },
      'If-Match': '"file-etag,3"',
      confirm: true,
    });

    const [, options] = vi.mocked(graphClient.graphRequest).mock.calls[0];
    expect(options?.headers).toMatchObject({ 'If-Match': '"file-etag,3"' });
  });

  it('forwards the file ETag as an If-Match header when renaming or moving a drive item', async () => {
    await registered('move-rename-onedrive-item').handler({
      driveId: 'drive-1',
      driveItemId: 'item-1',
      body: { name: 'renamed.txt' },
      'If-Match': '"file-etag,3"',
      confirm: true,
    });

    const [, options] = vi.mocked(graphClient.graphRequest).mock.calls[0];
    expect(options?.headers).toMatchObject({ 'If-Match': '"file-etag,3"' });
  });

  // A message has no eTag field or ETag header; its version is changeKey (#931)
  it.each([
    ['update-mail-message', {}],
    ['update-shared-mailbox-message', { userId: 'shared@example.com' }],
  ])('takes a changeKey as If-Match on %s', async (toolName, mailbox) => {
    const tool = registered(toolName);
    expect((tool.shape['If-Match'] as z.ZodType)?.description).toContain('changeKey');
    const entry = buildToolsRegistry(false, true).get(toolName);
    expect(entry).toBeDefined();
    expect(
      describeToolSchema(entry!.tool, entry!.config).parameters.find((p) => p.name === 'If-Match')
    ).toMatchObject({ in: 'Header', required: false, schema: { type: 'string' } });

    vi.mocked(graphClient.graphRequest).mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"error":"412 ErrorIrresolvableConflict"}' }],
      isError: true,
    });
    const result = await tool.handler({
      ...mailbox,
      messageId: 'm1',
      body: { subject: 'Updated' },
      'If-Match': 'CQAAABYAAAstale',
      confirm: true,
    });

    // The conflict reaches the caller; a retry with a newer key would overwrite the other edit
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ErrorIrresolvableConflict');
    expect(graphClient.graphRequest).toHaveBeenCalledTimes(1);
    const [, options] = vi.mocked(graphClient.graphRequest).mock.calls[0];
    expect(options?.headers).toMatchObject({ 'If-Match': 'CQAAABYAAAstale' });
    expect(JSON.parse(options?.body as string)).toEqual({ subject: 'Updated' });
  });

  // Some clients fill optional params with an empty value
  it.each(['', null])('sends no If-Match header when it is %j', async (value) => {
    const result = await registered('update-mail-message').handler({
      messageId: 'm1',
      body: { isRead: true },
      'If-Match': value,
      confirm: true,
    });

    expect(result.isError).toBeFalsy();
    const [, options] = vi.mocked(graphClient.graphRequest).mock.calls[0];
    expect(options?.headers).not.toHaveProperty('If-Match');
  });

  it('sends no If-Match header on a file upload when none is given', async () => {
    await registered('upload-file-content').handler({
      driveId: 'drive-1',
      driveItemId: 'root:/docs/a.txt:',
      body: Buffer.from('hello').toString('base64'),
      confirm: true,
    });

    const [, options] = vi.mocked(graphClient.graphRequest).mock.calls[0];
    expect(options?.headers).not.toHaveProperty('If-Match');
  });

  it.each([
    [{ search: '*' }, 'search=*'],
    [{ search: ' " * " ' }, 'search=*'],
    [{ search: '  *  ' }, 'search=*'],
    [{ $search: 'marketing' }, 'search=marketing'],
    [{ search: '"marketing team"' }, 'search="marketing team"'],
    [
      {
        search: '*',
        skiptoken: 'https://graph.microsoft.com/v1.0/sites?search=*&$skiptoken=s!abc',
      },
      '$skiptoken=s!abc&search=*',
    ],
  ])('sends the SharePoint site search as plain search: %o', async (params, query) => {
    await registered('search-sharepoint-sites').handler(params);
    const url = vi.mocked(graphClient.graphRequest).mock.calls[0][0];
    expect(decodeURIComponent(url)).toBe(`/sites?${query}`);
  });

  it('keeps $search on other search tools', async () => {
    await registered('list-users').handler({ search: '"displayName:jane"' });
    expect(decodeURIComponent(vi.mocked(graphClient.graphRequest).mock.calls[0][0])).toContain(
      '$search='
    );
  });

  const NON_INDEXED = 'HonorNonIndexedQueriesWarningMayFailRandomly';

  function preferSent(call = -1): string[] {
    const [, options] = vi.mocked(graphClient.graphRequest).mock.calls.at(call)!;
    return (options?.headers?.Prefer ?? '').split(', ');
  }

  // A value for every path param of a generated path such as /sites/:siteId/lists/:listId
  function placeholders(path: string): Record<string, string> {
    return Object.fromEntries(
      [...path.matchAll(/:([a-zA-Z][a-zA-Z0-9]*)/g)].map((m) => [m[1], 'x'])
    );
  }

  it('lists site pages through the sitePage cast', async () => {
    const siteId = 'contoso.sharepoint.com,1111,2222';
    await registered('list-sharepoint-site-pages').handler({
      siteId,
      filter: "promotionKind eq 'newsPost'",
      top: 5,
    });
    const url = vi.mocked(graphClient.graphRequest).mock.calls[0][0];
    expect(url.split('?')[0]).toBe(`/sites/${encodeURIComponent(siteId)}/pages/graph.sitePage`);
    const query = new URLSearchParams(url.split('?')[1]);
    expect(query.get('$filter')).toBe("promotionKind eq 'newsPost'");
    expect(query.get('$top')).toBe('5');
  });

  it('reads a site page through the sitePage cast', async () => {
    const siteId = 'contoso.sharepoint.com,1111,2222';
    await registered('get-sharepoint-site-page').handler({
      siteId,
      baseSitePageId: 'p1',
      expand: 'canvasLayout',
    });
    expect(vi.mocked(graphClient.graphRequest).mock.calls[0][0]).toBe(
      `/sites/${encodeURIComponent(siteId)}/pages/p1/graph.sitePage?$expand=canvasLayout`
    );
  });

  it('lets exactly the SharePoint list item tools filter on a column with no index', async () => {
    const registry = buildToolsRegistry(false, true);
    const sending: string[] = [];
    const unreached: string[] = [];
    for (const call of server.registerTool.mock.calls) {
      const name = call[0] as string;
      const tool = registry.get(name)?.tool;
      const { shape } = (call[1] as { inputSchema: { shape: object } }).inputSchema;
      if (!tool || !('filter' in shape)) continue;
      vi.mocked(graphClient.graphRequest).mockClear();
      await registered(name).handler({ ...placeholders(tool.path), filter: "id eq 'x'" });
      if (vi.mocked(graphClient.graphRequest).mock.calls.length === 0) unreached.push(name);
      else if (preferSent().includes(NON_INDEXED)) sending.push(name);
    }
    // A tool that never reached Graph was not checked
    expect(unreached).toEqual([]);
    expect(sending.sort()).toEqual(['list-drive-list-items', 'list-sharepoint-site-list-items']);
  });

  it.each([
    ['list-sharepoint-site-list-items', { siteId: 's1', listId: 'l1' }],
    ['list-drive-list-items', { driveId: 'd1' }],
  ])(
    'asks Graph to run a non-indexed query on %s only with $filter or $orderby',
    async (name, ids) => {
      vi.stubEnv('MS365_MCP_BODY_FORMAT', 'text');
      const { handler } = registered(name);
      const prefer = async (params: Record<string, unknown>) => {
        vi.mocked(graphClient.graphRequest).mockClear();
        await handler({ ...ids, ...params });
        expect(graphClient.graphRequest).toHaveBeenCalledOnce();
        return preferSent();
      };

      expect(await prefer({ expand: 'fields' })).not.toContain(NON_INDEXED);
      // Graph reads Prefer as a list, so the body format it already carries stays
      expect(await prefer({ filter: "fields/Status eq 'Approved'" })).toEqual([
        'outlook.body-content-type="text"',
        NON_INDEXED,
      ]);
      expect(await prefer({ $orderby: 'fields/Status' })).toContain(NON_INDEXED);
      // Neither of these filters or sorts
      expect(await prefer({ filter: ' ', orderby: [] })).not.toContain(NON_INDEXED);

      vi.stubEnv('MS365_MCP_BODY_FORMAT', 'html');
      expect(await prefer({ filter: "fields/Status eq 'Approved'" })).toEqual([NON_INDEXED]);
    }
  );

  it('keeps asking for the non-indexed query on each page of fetchAllPages', async () => {
    const page = (body: object) => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
    vi.mocked(graphClient.graphRequest)
      .mockResolvedValueOnce(
        page({
          value: [{ id: '1' }],
          '@odata.nextLink':
            'https://graph.microsoft.com/v1.0/drives/d1/list/items?$filter=fields%2fStatus+eq+%27Approved%27&$skiptoken=abc',
        })
      )
      .mockResolvedValueOnce(page({ value: [{ id: '2' }] }));

    const result = await registered('list-drive-list-items').handler({
      driveId: 'd1',
      filter: "fields/Status eq 'Approved'",
      fetchAllPages: true,
    });

    const calls = vi.mocked(graphClient.graphRequest).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][0]).toContain('$skiptoken=abc');
    expect(preferSent(0)).toContain(NON_INDEXED);
    expect(preferSent(1)).toContain(NON_INDEXED);
    expect(JSON.parse(result.content[0].text).value).toHaveLength(2);
  });

  it('asks for the non-indexed query on a skiptoken page that repeats the filter', async () => {
    await registered('list-drive-list-items').handler({
      driveId: 'd1',
      filter: "fields/Status eq 'Approved'",
      skiptoken: 'https://graph.microsoft.com/v1.0/drives/d1/list/items?$top=2&$skiptoken=abc',
    });
    expect(vi.mocked(graphClient.graphRequest).mock.calls[0][0]).toContain('$skiptoken=abc');
    expect(preferSent()).toContain(NON_INDEXED);
  });

  // Checked against Graph on a document library. The column tools ignore $top, $filter,
  // $orderby and $search and return every column. List items ignore $search. Everything
  // else left out here is a 400, bar $count on content types, whose shared description
  // is about mail (as on list-rooms). Site pages: $skip and $search are a 400, $expand on
  // the list is left out because canvasLayout would bring every page's content.
  it.each([
    ['list-sharepoint-site-pages', ['select', 'filter', 'orderby', 'top', 'skiptoken']],
    ['get-sharepoint-site-page', ['select', 'expand']],
    ['get-drive-list', ['select', 'expand']],
    ['get-drive-item-list-item', ['select', 'expand']],
    ['list-drive-list-columns', ['select', 'expand']],
    ['list-sharepoint-site-columns', ['select', 'expand']],
    ['list-drive-list-items', ['select', 'expand', 'filter', 'orderby', 'top', 'skiptoken']],
    [
      'list-sharepoint-site-list-items',
      ['select', 'expand', 'filter', 'orderby', 'top', 'skiptoken'],
    ],
    [
      'list-sharepoint-site-content-types',
      ['select', 'expand', 'filter', 'orderby', 'top', 'skiptoken'],
    ],
    [
      'list-sharepoint-list-content-types',
      ['select', 'expand', 'filter', 'orderby', 'top', 'skiptoken'],
    ],
  ])('offers only the query options Graph honours on %s', async (name, honoured) => {
    const all = [
      'select',
      'expand',
      'filter',
      'orderby',
      'top',
      'skip',
      'count',
      'search',
      'skiptoken',
    ];
    const { shape, handler } = registered(name);
    expect(all.filter((option) => option in shape)).toEqual(honoured);

    const entry = buildToolsRegistry(false, true).get(name)!;
    const discovered = describeToolSchema(entry.tool, entry.config).parameters.map((p) => p.name);
    expect(all.filter((option) => discovered.includes(option))).toEqual(honoured);

    // One that is left out is refused here, not sent
    const result = await handler({ ...placeholders(entry.tool.path), skip: 1 });
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error: 'invalid_query_parameter',
      parameter: '$skip',
    });
    expect(graphClient.graphRequest).not.toHaveBeenCalled();
  });
});

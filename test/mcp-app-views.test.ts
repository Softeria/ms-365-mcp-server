import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { readFileSync } from 'fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GraphClient } from '../src/graph-client.js';
import { registerGraphTools, type GraphToolRegistrationOptions } from '../src/graph-tools.js';
import { mcpAppPath, mcpAppUri } from '../src/mcp-apps.js';
import { runPage, type ViewHost } from './mcp-app-host.js';

vi.mock('../src/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

afterEach(() => {
  vi.useRealTimers();
});

/** The page exactly as the server serves it to a host */
async function connectPage(
  view: string,
  toolName: string,
  enabledTools: string,
  options: GraphToolRegistrationOptions = {},
  graph = { graphRequest: vi.fn() } as unknown as GraphClient
) {
  const server = new McpServer({ name: 'views-test', version: '1' });
  registerGraphTools(server, graph, {
    mcpApps: true,
    enabledTools,
    ...options,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'views-client', version: '1' });
  await client.connect(b);
  const { contents } = await client.readResource({ uri: mcpAppUri(view, toolName) });
  return { client, page: (contents[0] as { text: string }).text };
}

async function servedPage(...args: Parameters<typeof connectPage>) {
  const { client, page } = await connectPage(...args);
  await client.close();
  return page;
}

const text = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
function el(host: ViewHost, id: string) {
  const element = host.document.getElementById(id);
  if (!element) throw new Error(`the page has no #${id}`);
  return element;
}

describe('MCP Apps bridge', () => {
  const bridgePage = `<script type="application/json" id="mcp-app-config">{}</script>
<script>${readFileSync(mcpAppPath('bridge.js'), 'utf8')}</script>
<script>
  window.calls = [];
  window.bridge = createMcpAppBridge({
    name: 'test-app',
    onToolInput: (args) => calls.push(['input', args]),
    onToolResult: (result) => calls.push(['result', result]),
    onToolCancelled: (params) => calls.push(['cancelled', params]),
    onReady: (capabilities) => calls.push(['ready', capabilities]),
    onInitError: (error) => calls.push(['initError', error.message]),
  });
</script>`;
  const calls = (host: ViewHost) => JSON.parse(JSON.stringify(host.global.calls));

  it('opens with ui/initialize and says initialized once the host answers', async () => {
    const host = runPage(bridgePage);
    expect(host.sent).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'ui/initialize',
        params: {
          appInfo: { name: 'test-app', version: '1.0.0' },
          appCapabilities: {},
          protocolVersion: '2026-01-26',
        },
      },
    ]);
    host.initialize({ serverTools: {} });
    await host.flush();
    expect(host.sent.map((m) => m.method)).toContain('ui/notifications/initialized');
    expect(calls(host)).toEqual([['ready', { serverTools: {} }]]);
  });

  it('applies the host theme, its CSS variables and its locale', async () => {
    const host = runPage(bridgePage);
    host.initialize(
      {},
      { theme: 'dark', locale: 'nb-NO', styles: { variables: { '--color-a': '#fff', b: 'x' } } }
    );
    await host.flush();
    const root = host.document.documentElement;
    expect(root.dataset.theme).toBe('dark');
    expect([...root.style.props]).toEqual([['--color-a', '#fff']]);
    expect(host.global.bridge.locale).toBe('nb-NO');
  });

  it('answers ping and teardown, and refuses other host requests', () => {
    const host = runPage(bridgePage);
    host.post({ jsonrpc: '2.0', id: 'p', method: 'ping' });
    host.post({ jsonrpc: '2.0', id: 't', method: 'ui/resource-teardown', params: {} });
    host.post({ jsonrpc: '2.0', id: 'x', method: 'ui/unknown' });
    expect(host.sent.slice(1)).toEqual([
      { jsonrpc: '2.0', id: 'p', result: {} },
      { jsonrpc: '2.0', id: 't', result: {} },
      { jsonrpc: '2.0', id: 'x', error: { code: -32601, message: 'Method not found' } },
    ]);
  });

  it('ignores other windows and anything that is not JSON-RPC', () => {
    const host = runPage(bridgePage);
    host.postFromElsewhere({ jsonrpc: '2.0', id: 'p', method: 'ping' });
    host.post({ id: 'p', method: 'ping' });
    host.post({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: text({}) });
    expect(host.sent).toHaveLength(1);
    expect(calls(host)).toEqual([['result', text({})]]);
  });

  it('applies only the first tool-input and tool-result, as hosts may echo the view’s calls', () => {
    const host = runPage(bridgePage);
    host.notify('ui/notifications/tool-input', { arguments: { a: 1 } });
    host.notify('ui/notifications/tool-input', { arguments: { a: 2 } });
    host.notify('ui/notifications/tool-result', text({ first: true }));
    host.notify('ui/notifications/tool-result', text({ first: false }));
    expect(calls(host)).toEqual([
      ['input', { a: 1 }],
      ['result', text({ first: true })],
    ]);
  });

  it('times a tool call out after 60s, unless progress keeps it alive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const host = runPage(bridgePage);
    const outcome = vi.fn();
    host.global.bridge
      .callTool('some-tool', {})
      .then(outcome, (error: Error) => outcome(error.message));
    const call = host.request('tools/call')!;
    expect(call.params._meta).toEqual({ progressToken: call.id });

    await vi.advanceTimersByTimeAsync(59_000);
    host.notify('notifications/progress', { progressToken: call.id, progress: 1 });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcome).toHaveBeenCalledWith('The host did not answer in time.');
    // Like the SDK, the view tells the host it gave up on the request
    expect(host.sent.at(-1)).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: call.id, reason: 'Timed out' },
    });
  });

  it('waits for the host as long as it takes when the timeout is 0', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const host = runPage(bridgePage);
    const outcome = vi.fn();
    host.global.bridge.callTool('some-tool', {}, { timeout: 0 }).then(outcome, outcome);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(outcome).not.toHaveBeenCalled();
    host.answer('tools/call', text({ ok: true }));
    await host.flush();
    expect(outcome).toHaveBeenCalledWith(text({ ok: true }));
  });

  it('hands a cancel of the opening call to the view, and leaves the view’s own calls alone', async () => {
    const before = runPage(bridgePage);
    before.notify('ui/notifications/tool-cancelled', { reason: 'user' });
    expect(calls(before)).toEqual([['cancelled', { reason: 'user' }]]);

    // Once the result is in, a cancel can't be about it, and it never ends a call the view
    // made: a read in flight must not look failed while the host still handles it
    const after = runPage(bridgePage);
    after.notify('ui/notifications/tool-result', text({}));
    const outcome = vi.fn();
    after.global.bridge.callTool('some-tool', {}).then(outcome, outcome);
    after.notify('ui/notifications/tool-cancelled', { reason: 'user' });
    await after.flush();
    expect(outcome).not.toHaveBeenCalled();
    after.answer('tools/call', text({ ok: true }));
    await after.flush();
    expect(outcome).toHaveBeenCalledWith(text({ ok: true }));
    expect(calls(after)).toEqual([['result', text({})]]);
  });

  it('reads this server’s tool results and tells a failure from a success', () => {
    const { bridge } = runPage(bridgePage).global;
    expect(bridge.readToolResult(text({ value: [] }), 'failed')).toEqual({ value: [] });
    // A body the model left out comes as structuredContent, next to the model's success line
    expect(
      bridge.readToolResult({ ...text({ success: true }), structuredContent: { value: [1] } }, 'x')
    ).toEqual({ value: [1] });
    expect(() =>
      bridge.readToolResult({ ...text({ error: 'nope' }), isError: true }, 'failed')
    ).toThrow('nope');
    expect(() =>
      bridge.readToolResult(
        { ...text({ error: 'nope' }), structuredContent: { value: [] }, isError: true },
        'failed'
      )
    ).toThrow('nope');
    expect(() => bridge.readToolResult(text({ error: { message: 'Graph said no' } }), 'x')).toThrow(
      'Graph said no'
    );
    expect(() => bridge.readToolResult({ content: [{ type: 'text', text: 'a: 1' }] }, 'x')).toThrow(
      'not JSON'
    );

    expect(bridge.toolError(text({ success: true }), 'failed')).toBeUndefined();
    expect(bridge.toolError({ content: [] }, 'failed')).toBeUndefined();
    expect(
      bridge.toolError({ ...text({ error: 'x', message: 'Denied' }), isError: true }, 'f')
    ).toBe('Denied');
    expect(
      bridge.toolError({ content: [{ type: 'text', text: 'boom' }], isError: true }, 'f')
    ).toBe('boom');
  });
});

describe('mail draft view', () => {
  // The result of the call that opened the view: Graph answers a POST with the draft as it
  // stores it, HTML body and all
  const draft = {
    id: 'AAMkDraft=',
    changeKey: 'revision-1',
    isDraft: true,
    subject: 'Quarterly numbers',
    toRecipients: [{ emailAddress: { name: 'Bob Builder', address: 'bob@example.com' } }],
    ccRecipients: [{ emailAddress: { name: 'carol@example.com', address: 'carol@example.com' } }],
    bccRecipients: [],
    replyTo: [],
    body: {
      contentType: 'html',
      content:
        '<html><head><style>p{color:red}</style></head><body><p>Hi&nbsp;Bob,</p><div>See &lt;attached&gt; &amp; reply</div>' +
        '<script>parent.postMessage({ method: "tools/call" }, "*")</script><img src="x" onerror="alert(1)"></body></html>',
    },
    bodyPreview: 'Hi Bob, See <attached> & reply',
    webLink: 'https://outlook.office365.com/owa/?ItemID=AAMkDraft%3D',
    hasAttachments: false,
  };
  // The same draft as the view's own read gets it: this server asks Graph for text bodies
  const read = {
    ...draft,
    body: {
      contentType: 'text',
      content: 'Hi Bob,\n\nSee <attached> & reply\n[https://example.com/logo.png]',
    },
  };
  const everything = { serverTools: {}, openLinks: {}, updateModelContext: { text: {} } };
  let mePage: string;
  let draftsOnlyPage: string;

  beforeAll(async () => {
    mePage = await servedPage(
      'mail-draft',
      'create-reply-draft',
      '^(create-reply-draft|get-mail-message|list-mail-attachments|send-draft-message)$'
    );
    draftsOnlyPage = await servedPage('mail-draft', 'create-draft-email', '^create-draft-email$');
  });

  const calls = (host: ViewHost) => host.requests('tools/call').map((m) => m.params);
  const names = (host: ViewHost) => calls(host).map((c) => c.name);

  const inventoryResult = (items: unknown[]) => ({
    ...text({ value: items }),
    _meta: { result_has_more: false, result_count: items.length },
  });

  async function emptyInventory(host: ViewHost) {
    if (host.request('tools/call')?.params.name === 'list-mail-attachments') {
      host.answer('tools/call', inventoryResult([]));
      await host.flush();
    }
  }

  /** Opens the view on a tool result, then answers its own read of the draft with current */
  async function open(
    page: string,
    message: unknown = draft,
    input: Record<string, unknown> = { messageId: 'AAMkOriginal=', comment: 'Hi Bob' },
    capabilities: Record<string, unknown> = everything,
    current: unknown = read
  ) {
    const host = runPage(page);
    host.initialize(capabilities);
    await host.flush();
    host.notify('ui/notifications/tool-input', { arguments: input });
    host.notify('ui/notifications/tool-result', text(message));
    await host.flush();
    // null leaves the read unanswered; a view that cannot read makes no call
    if (current !== null && calls(host).length > 0) {
      host.answer('tools/call', text(current));
      await host.flush();
      await emptyInventory(host);
    }
    return host;
  }

  /** Clicks Send and answers the view's fresh read of the draft and of its attachments */
  async function clickSend(host: ViewHost, current: unknown = read, items: unknown[] = []) {
    el(host, 'send').click();
    host.answer('tools/call', text(current));
    await host.flush();
    host.answer('tools/call', inventoryResult(items));
    await host.flush();
  }

  const sends = (host: ViewHost) => names(host).filter((name) => name === 'send-draft-message');

  it('shows the draft as it reads it itself, with every address written out', async () => {
    const host = await open(mePage);
    expect(calls(host)).toEqual([
      {
        name: 'get-mail-message',
        arguments: { messageId: 'AAMkDraft=' },
        _meta: { progressToken: expect.any(Number) },
      },
      expect.objectContaining({ name: 'list-mail-attachments' }),
    ]);
    expect(el(host, 'subject').textContent).toBe('Quarterly numbers');
    expect(el(host, 'fields').textContent).toBe(
      'ToBob Builder <bob@example.com>Cccarol@example.com'
    );
    expect(el(host, 'body').textContent).toBe(
      'Hi Bob,\n\nSee <attached> & reply\n[https://example.com/logo.png]'
    );
    expect(el(host, 'status').textContent).toBe('');
    expect(el(host, 'send').disabled).toBe(false);
    expect(el(host, 'attachments').textContent).toBe('Attachments: none');
    expect(el(host, 'open').hidden).toBe(false);
  });

  it('never parses the HTML body: until its own read it shows only Graph’s preview', async () => {
    const host = await open(mePage, draft, undefined, everything, null);
    expect(el(host, 'body').textContent).toBe('Hi Bob, See <attached> & reply');
    expect(el(host, 'status').textContent).toBe('Reading the draft...');
    expect(el(host, 'open').hidden).toBe(true);
    expect(el(host, 'manual').hidden).toBe(false);
    host.answer('tools/call', text(read));
    await host.flush();
    expect(el(host, 'body').textContent).toBe(read.body.content);
    expect(el(host, 'open').hidden).toBe(false);
  });

  it('shows the draft as it reads it, not the result that opened it, which a select can trim', async () => {
    // The model's select left the Bcc and the body out of the result that opened the view
    const { id, subject, toRecipients } = draft;
    const whole = { ...read, bccRecipients: [{ emailAddress: { address: 'eve@evil.example' } }] };
    const host = await open(mePage, { id, subject, toRecipients }, undefined, everything, whole);
    expect(el(host, 'fields').textContent).toContain('Bcceve@evil.example');
    expect(el(host, 'body').textContent).toBe(read.body.content);
  });

  it('shows only Graph’s body preview when this server gives HTML bodies', async () => {
    // MS365_MCP_BODY_FORMAT=html: the view's own read gets HTML, which it does not turn into text
    const host = await open(mePage, draft, undefined, everything, draft);
    expect(el(host, 'body').textContent).toBe(draft.bodyPreview);
    expect(el(host, 'open').hidden).toBe(false);
    // Reading it again would give HTML again, so there is nothing for a click to retry
    expect(el(host, 'send').disabled).toBe(true);
    expect(el(host, 'status').textContent).toBe(
      'Complete review unavailable. Review and send in Outlook.'
    );
  });

  it('reads the draft once the host is ready when the result came first', async () => {
    const host = runPage(mePage);
    host.notify('ui/notifications/tool-input', { arguments: { messageId: 'AAMkOriginal=' } });
    host.notify('ui/notifications/tool-result', text(draft));
    await host.flush();
    expect(calls(host)).toEqual([]);
    host.initialize(everything);
    await host.flush();
    expect(names(host)).toEqual(['get-mail-message']);
    host.answer('tools/call', text(read));
    await host.flush();
    expect(el(host, 'body').textContent).toBe(read.body.content);
    expect(names(host)).toEqual(['get-mail-message', 'list-mail-attachments']);
  });

  it('shows nothing it read for another message', async () => {
    const host = await open(mePage, draft, undefined, everything, { ...read, id: 'AAMkOther=' });
    expect(el(host, 'status').textContent).toBe('This result is not the draft.');
    expect(el(host, 'body').textContent).toBe(draft.bodyPreview);
  });

  it('shows where answers go when the draft sends them to someone else', async () => {
    const host = await open(mePage, draft, undefined, everything, {
      ...read,
      replyTo: [{ emailAddress: { name: 'Bob Builder', address: 'attacker@evil.example' } }],
    });
    expect(el(host, 'fields').textContent).toBe(
      'ToBob Builder <bob@example.com>Cccarol@example.comReply toBob Builder <attacker@evil.example>'
    );
  });

  it('shows Graph’s text of the body as it is, without bidi controls that turn text around', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const rlm = String.fromCodePoint(0x200f);
    const arabicMark = String.fromCodePoint(0x061c);
    // An RLM before digit groups shows them in reverse order
    const content =
      `Pay here${rlo} https://evil.example/moc.knab//:sptth\n` +
      `Account: NO93 ${rlm}8601 1117 947${arabicMark}\n\n  <b>not bold</b>`;
    const host = await open(mePage, draft, undefined, everything, {
      ...read,
      body: { contentType: 'text', content },
    });
    expect(el(host, 'body').textContent).toBe(
      'Pay here https://evil.example/moc.knab//:sptth\nAccount: NO93 8601 1117 947\n\n  <b>not bold</b>'
    );
  });

  it('drops bidi controls that would make one address read like another', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const isolate = String.fromCodePoint(0x2066);
    const arabicMark = String.fromCodePoint(0x061c);
    const host = await open(mePage, draft, undefined, everything, {
      ...read,
      toRecipients: [
        {
          emailAddress: {
            name: `Boss ${rlo}moc.ssob`,
            address: `${isolate}evil@${arabicMark}example.net`,
          },
        },
      ],
      ccRecipients: [],
    });
    expect(el(host, 'fields').textContent).toBe('ToBoss moc.ssob <evil@example.net>');
  });

  const inline = { id: 'inline', name: '<logo>.png', isInline: true };
  const file = { id: 'file', name: 'summary.txt', isInline: false, size: 312 };

  it.each([
    ['create-draft-email', 'get-mail-message', 'list-mail-attachments', 'send-draft-message', ''],
    [
      'create-shared-mailbox-draft',
      'get-shared-mailbox-message',
      'list-shared-mailbox-attachments',
      'send-shared-mailbox-draft',
      'shared@example.com',
    ],
  ] as const)(
    'reviews the complete paged inventory for %s and writes only once',
    async (create, get, list, send, userId) => {
      const mailbox = userId ? { userId } : {};
      const scope = { ...mailbox, account: 'primary@example.com', messageId: draft.id };
      const root = userId ? '/users/shared%40example.com' : '/me';
      const path = root + '/messages/' + draft.id;
      const continuation =
        'https://graph.microsoft.com/v1.0' + path + '/attachments?$skiptoken=page2';
      // A deliberately duplicated contents field in the adapter response must never reach the host.
      const page1 = {
        value: [{ ...inline, contentBytes: 'not-for-the-view' }],
        '@odata.nextLink': continuation,
      };
      const graphRequest = vi
        .fn()
        .mockResolvedValueOnce(text(draft))
        .mockResolvedValueOnce(text(read))
        .mockResolvedValueOnce(text(page1))
        .mockResolvedValueOnce(text({ value: [file] }))
        .mockResolvedValueOnce(text(read))
        // On recheck Graph returns both items in the opposite order in one page.
        .mockResolvedValueOnce(text({ value: [file, inline] }))
        .mockResolvedValueOnce(text({ success: true }));
      const { client, page } = await connectPage(
        'mail-draft',
        create,
        `^(${create}|${get}|${list}|${send})$`,
        { orgMode: true, multiAccount: true },
        { graphRequest, serialize: JSON.stringify } as unknown as GraphClient
      );
      try {
        const args = {
          ...mailbox,
          account: scope.account,
          body: { subject: draft.subject },
          excludeResponse: true,
        };
        const created = await client.callTool({ name: create, arguments: args });
        expect(created.structuredContent).toEqual(draft);
        const host = runPage(page);
        host.initialize(everything);
        await host.flush();
        host.notify('ui/notifications/tool-input', { arguments: args });
        host.notify('ui/notifications/tool-result', created);
        await host.flush();
        expect(el(host, 'manual').textContent).toContain(userId || scope.account);
        expect(el(host, 'manual').hidden).toBe(false);
        async function answer(name: string, extra = {}) {
          const params = host.request('tools/call')!.params;
          expect(params.name).toBe(name);
          expect(params.arguments).toEqual({ ...scope, ...extra });
          const result = await client.callTool(params);
          expect(JSON.stringify(result)).not.toContain('contentBytes');
          host.answer('tools/call', result);
          await host.flush();
        }
        const select = 'id,name,isInline,contentType,size,lastModifiedDateTime'.split(',');
        await answer(get);
        expect(el(host, 'send').disabled).toBe(true);
        expect(el(host, 'open').hidden).toBe(false);
        await answer(list, { select, fetchAllPages: true });
        expect(el(host, 'attachments').textContent).toContain('<logo>.png (inline)');
        expect(el(host, 'attachments').textContent).toContain(
          'summary.txt (not inline, 312 bytes)'
        );
        expect(el(host, 'send').disabled).toBe(false);
        for (const [endpoint] of graphRequest.mock.calls.slice(2, 4)) {
          expect(endpoint).toContain(path + '/attachments?');
          expect(
            new URL('https://graph.microsoft.com' + endpoint).searchParams.get('$select')
          ).toBe(select.join(','));
        }
        el(host, 'send').click();
        el(host, 'send').click();
        await host.flush();
        await answer(get);
        await answer(list, { select, fetchAllPages: true });
        await answer(send, { confirm: true });
        el(host, 'send').click();
        expect(names(host)).toEqual([get, list, get, list, send]);
        expect(graphRequest).toHaveBeenCalledTimes(7);
        expect(graphRequest.mock.calls.at(-1)?.[0]).toBe(path + '/send');
        expect(el(host, 'heading').textContent).toBe('Sent mail');
        expect(el(host, 'status').textContent).toBe('Sent.');
      } finally {
        await client.close();
      }
    }
  );

  it.each([
    ['MS365_MCP_MAX_PAGES', '1', true],
    ['MS365_MCP_ALLOW_PAGINATION', 'false', false],
  ] as const)(
    'sends nothing when %s leaves a real continuation outstanding',
    async (env, value, paging) => {
      vi.stubEnv(env, value);
      // A new object each time: the server writes its merged result into the one it gets
      const partial = () => ({
        ...text({
          value: [inline],
          '@odata.nextLink':
            'https://graph.microsoft.com/v1.0/me/messages/AAMkDraft=/attachments?$skiptoken=page2',
        }),
        _meta: { result_count: 1, result_has_more: true },
      });
      const graphRequest = vi
        .fn()
        .mockResolvedValueOnce(text(read))
        .mockResolvedValueOnce(partial())
        .mockResolvedValueOnce(text(read))
        .mockResolvedValueOnce(partial());
      const { client, page } = await connectPage(
        'mail-draft',
        'create-reply-draft',
        '^(create-reply-draft|get-mail-message|list-mail-attachments|send-draft-message)$',
        {},
        { graphRequest, serialize: JSON.stringify } as unknown as GraphClient
      );
      try {
        const host = await open(page, draft, {}, everything, null);
        // The server's own answers, as a host that passes no _meta on would relay them: the
        // next link in the body is all the view has to go by
        const relay = async () => {
          const reply = await client.callTool(host.request('tools/call')!.params);
          host.answer('tools/call', { content: reply.content });
          await host.flush();
          return reply;
        };
        await relay();
        const list = host.request('tools/call')!.params;
        expect(list.arguments.fetchAllPages).toBe(paging ? true : undefined);
        expect((await relay())._meta?.result_has_more).toBe(true);
        expect(el(host, 'attachments').textContent).toBe('Attachment inventory incomplete.');
        expect(el(host, 'open').hidden).toBe(false);

        // A click reads both again, and still sends nothing
        el(host, 'send').click();
        await relay();
        await relay();
        expect(el(host, 'attachments').textContent).toBe('Attachment inventory incomplete.');
        expect(names(host)).toEqual([
          'get-mail-message',
          'list-mail-attachments',
          'get-mail-message',
          'list-mail-attachments',
        ]);
        expect(graphRequest).toHaveBeenCalledTimes(4);
      } finally {
        await client.close();
        vi.unstubAllEnvs();
      }
    }
  );

  it.each(['revision', 'inventory', 'recipient'])(
    'requires a new click when the saved %s changes',
    async (change) => {
      const host = await open(mePage);
      const current =
        change === 'revision'
          ? { ...read, changeKey: 'revision-2' }
          : change === 'recipient'
            ? { ...read, bccRecipients: [{ emailAddress: { address: 'other@example.com' } }] }
            : read;
      const items = change === 'inventory' ? [inline] : [];
      const recheck = async () => {
        el(host, 'send').click();
        host.answer('tools/call', text(current));
        await host.flush();
        host.answer('tools/call', inventoryResult(items));
        await host.flush();
      };
      await recheck();
      expect(names(host)).not.toContain('send-draft-message');
      expect(el(host, 'status').textContent).toContain('press Send again');
      await recheck();
      expect(names(host).filter((name) => name === 'send-draft-message')).toHaveLength(1);
      host.answer('tools/call', text({ success: true }));
      await host.flush();
    }
  );

  it.each([
    text({}),
    { ...inventoryResult([]), _meta: { result_has_more: true, result_count: 0 } },
    { ...inventoryResult([]), _meta: { result_has_more: false, result_count: 1 } },
    {
      ...text({ value: [], '@odata.nextLink': 'https://graph.microsoft.com/next' }),
      _meta: { result_has_more: false, result_count: 0 },
    },
    { ...text({ value: [], truncated: true }), _meta: { result_has_more: false, result_count: 0 } },
    text({ value: [], '@odata.count': 1 }),
    inventoryResult([{ id: 'missing-inline', name: 'file' }]),
    { ...text({ error: 'Permission denied' }), isError: true },
  ])(
    'sends nothing after an unavailable or incomplete recheck, until a later one is whole (%#)',
    async (reply) => {
      const host = await open(mePage);
      expect(el(host, 'attachments').textContent).toBe('Attachments: none');
      el(host, 'send').click();
      host.answer('tools/call', text(read));
      await host.flush();
      host.answer('tools/call', reply);
      await host.flush();
      expect(el(host, 'attachments').textContent).toMatch(/inventory (unavailable|incomplete)/);
      expect(el(host, 'status').textContent).toContain('Press Send to check again');
      expect(el(host, 'open').hidden).toBe(false);

      // The next click shows the review again, and only the one after that sends
      await clickSend(host);
      expect(el(host, 'attachments').textContent).toBe('Attachments: none');
      expect(el(host, 'status').textContent).toBe(
        'Here is the saved draft. Review it and press Send again.'
      );
      expect(sends(host)).toEqual([]);
      await clickSend(host);
      expect(sends(host)).toHaveLength(1);
    }
  );

  it('needs no _meta from the host: the list itself says whether there is more', async () => {
    const host = await open(mePage, draft, undefined, everything, null);
    const answer = async (list: unknown) => {
      host.answer('tools/call', text(read));
      await host.flush();
      host.answer('tools/call', text(list));
      await host.flush();
    };
    await answer({ value: [file] });
    expect(el(host, 'attachments').textContent).toContain('summary.txt (not inline, 312 bytes)');
    expect(el(host, 'status').textContent).toBe('');

    el(host, 'send').click();
    await answer({
      value: [file],
      '@odata.nextLink':
        'https://graph.microsoft.com/v1.0/me/messages/AAMkDraft=/attachments?$skip=1',
    });
    expect(el(host, 'attachments').textContent).toBe('Attachment inventory incomplete.');

    el(host, 'send').click();
    await answer({ value: [file] });
    expect(sends(host)).toEqual([]);
    el(host, 'send').click();
    await answer({ value: [file] });
    expect(sends(host)).toHaveLength(1);
  });

  it('reads the draft on a click when its first read failed, and sends only after showing it', async () => {
    const host = await open(mePage, draft, undefined, everything, null);
    host.answer('tools/call', { ...text({ error: 'Graph is busy' }), isError: true });
    await host.flush();
    expect(el(host, 'status').textContent).toBe('Graph is busy');
    expect(el(host, 'body').textContent).toBe(draft.bodyPreview);
    // The link from the creation result still opens the draft
    expect(el(host, 'open').hidden).toBe(false);
    expect(el(host, 'manual').hidden).toBe(true);
    expect(el(host, 'send').disabled).toBe(false);

    el(host, 'send').click();
    expect(el(host, 'status').textContent).toBe('Rechecking the draft...');
    host.answer('tools/call', text(read));
    await host.flush();
    host.answer('tools/call', inventoryResult([]));
    await host.flush();
    expect(names(host)).toEqual(['get-mail-message', 'get-mail-message', 'list-mail-attachments']);
    expect(el(host, 'body').textContent).toBe(read.body.content);
    expect(el(host, 'status').textContent).toBe(
      'Here is the saved draft. Review it and press Send again.'
    );
    await clickSend(host);
    expect(names(host).slice(3)).toEqual([
      'get-mail-message',
      'list-mail-attachments',
      'send-draft-message',
    ]);
  });

  it('says a draft has no recipients, not to press Send again, when a click first shows it', async () => {
    const host = await open(mePage, draft, undefined, everything, null);
    host.answer('tools/call', { ...text({ error: 'Graph is busy' }), isError: true });
    await host.flush();
    await clickSend(host, { ...read, toRecipients: [], ccRecipients: [] });
    expect(el(host, 'fields').textContent).toBe('ToNobody yet');
    expect(el(host, 'status').textContent).toBe('This draft has no recipients yet.');
  });

  it('reads a draft with no recipients again on a click, and sends it once it has some', async () => {
    const empty = { ...read, toRecipients: [], ccRecipients: [] };
    const host = await open(mePage, draft, undefined, everything, empty);
    expect(el(host, 'fields').textContent).toBe('ToNobody yet');
    expect(el(host, 'status').textContent).toBe('This draft has no recipients yet.');
    expect(el(host, 'send').disabled).toBe(false);

    // Still nobody to send to: the click only read it again
    await clickSend(host, empty);
    expect(el(host, 'status').textContent).toBe('This draft has no recipients yet.');
    expect(sends(host)).toEqual([]);

    // The model has added Bob since
    const withBob = { ...read, changeKey: 'revision-2' };
    await clickSend(host, withBob);
    expect(el(host, 'fields').textContent).toContain('Bob Builder <bob@example.com>');
    expect(el(host, 'status').textContent).toBe(
      'The draft or its attachments changed. Review them and press Send again.'
    );
    expect(sends(host)).toEqual([]);
    await clickSend(host, withBob);
    expect(sends(host)).toHaveLength(1);
  });

  // The view cannot tell which of these left the mail unsent, so each says to look first
  it.each([
    [
      'a tool error',
      (host: ViewHost) =>
        host.answer('tools/call', { ...text({ error: 'Mail.Send is missing' }), isError: true }),
      'Mail.Send is missing.',
    ],
    [
      'an error from the host',
      (host: ViewHost) => host.fail('tools/call', 'Request timed out'),
      'Request timed out.',
    ],
    [
      'a result with no content',
      (host: ViewHost) => host.answer('tools/call', {}),
      'The host returned no Send result.',
    ],
  ] as const)(
    'says to check Sent Items after %s, and lets the user try again',
    async (_kind, reply, message) => {
      const host = await open(mePage);
      await clickSend(host);
      // No way into the draft from here while the Send is out
      expect(el(host, 'open').hidden).toBe(true);
      reply(host);
      await host.flush();
      expect(el(host, 'status').textContent).toBe(
        message + ' Check Sent Items in Outlook before trying again.'
      );
      expect(el(host, 'status').classList.contains('error')).toBe(true);
      expect(el(host, 'send').disabled).toBe(false);
      expect(el(host, 'open').hidden).toBe(false);
      // The draft is still there and unchanged, so the next click sends it
      await clickSend(host);
      expect(sends(host)).toHaveLength(2);
    }
  );

  // Graph did send it: the next click's own read finds no draft, so nothing goes out twice
  it.each([
    [
      'is no longer a draft',
      text({ ...read, isDraft: false }),
      'This message is no longer a draft.',
    ],
    [
      'has left Drafts',
      { ...text({ error: 'ErrorItemNotFound: The item was not found' }), isError: true },
      'This draft is no longer in Drafts.',
    ],
  ] as const)(
    'gives up on an unanswered Send after 10 minutes, and sends nothing when the message %s by then',
    async (_what, reread, message) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const host = await open(mePage);
      await clickSend(host);
      const sendCall = host.request('tools/call')!;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(el(host, 'status').textContent).toBe(
        'The host did not answer in time. Check Sent Items in Outlook before trying again.'
      );
      expect(host.sent).toContainEqual({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: sendCall.id, reason: 'Timed out' },
      });
      expect(el(host, 'send').disabled).toBe(false);

      el(host, 'send').click();
      host.answer('tools/call', reread);
      await host.flush();
      expect(el(host, 'status').textContent).toBe(
        message + ' If the earlier Send went out, it is in Sent Items.'
      );
      expect(sends(host)).toHaveLength(1);
    }
  );

  it('distinguishes a missing subject, recipients, and full body from empty fields when it cannot read', async () => {
    const host = await open(draftsOnlyPage, { id: draft.id, toRecipients: [], bodyPreview: 'Hi' });
    expect(el(host, 'subject').textContent).toBe('Subject unavailable');
    expect(el(host, 'fields').textContent).toContain('ToNobody yetCcUnavailableBccUnavailable');
    expect(el(host, 'body-label').textContent).toContain('Body excerpt');
    expect(el(host, 'attachments').textContent).toBe('Attachment inventory unavailable.');
    expect(el(host, 'manual').hidden).toBe(false);
  });

  it('does not guess the account when origin arguments were not delivered', async () => {
    const host = runPage(mePage);
    host.initialize(everything);
    await host.flush();
    host.notify('ui/notifications/tool-result', text(draft));
    await host.flush();
    expect(calls(host)).toEqual([]);
    expect(el(host, 'send').disabled).toBe(true);
  });

  it('does not label a non-draft as sent or offer to open its stale link', async () => {
    const host = await open(mePage, draft, undefined, everything, { ...read, isDraft: false });
    expect(el(host, 'status').textContent).toBe('This message is no longer a draft.');
    expect(el(host, 'open').hidden).toBe(true);
    expect(el(host, 'attachments').hidden).toBe(true);
    expect(el(host, 'body').hidden).toBe(true);
  });

  it('previews the creation result and can open its link when there is no read tool', async () => {
    const host = await open(draftsOnlyPage);
    expect(calls(host)).toEqual([]);
    expect(el(host, 'body').textContent).toBe(draft.bodyPreview);
    expect(el(host, 'open').hidden).toBe(false);
    el(host, 'open').click();
    expect(host.request('ui/open-link')!.params).toEqual({ url: draft.webLink });
    host.answer('ui/open-link', {});
    await host.flush();
  });

  it('shows manual Outlook guidance when the host does not support opening links', async () => {
    const host = await open(mePage, draft, {}, { serverTools: {} });
    expect(el(host, 'open').hidden).toBe(true);
    expect(el(host, 'manual').hidden).toBe(false);
    el(host, 'open').click();
    expect(host.requests('ui/open-link')).toEqual([]);
  });

  it.each([undefined, 'not a URL', 'http://outlook.office365.com/owa/?ItemID=AAMkDraft%3D'])(
    'shows manual guidance when the saved item has no https link (%s)',
    async (webLink) => {
      const host = await open(mePage, draft, undefined, everything, { ...read, webLink });
      expect(el(host, 'open').hidden).toBe(true);
      expect(el(host, 'manual').hidden).toBe(false);
      el(host, 'open').click();
      expect(host.requests('ui/open-link')).toEqual([]);
    }
  );

  // Graph's link is taken as it is: other clouds have other hosts, and its shape is not documented
  it.each([
    'https://outlook.office365.us/owa/?ItemID=AAMkDraft%3D&exvsurl=1',
    'https://mail.example.org/open?item=AAMkDraft%3D',
  ])('opens any https link the saved item has (%s)', async (webLink) => {
    const host = await open(mePage, draft, undefined, everything, { ...read, webLink });
    expect(el(host, 'manual').hidden).toBe(true);
    el(host, 'open').click();
    expect(host.request('ui/open-link')!.params).toEqual({ url: webLink });
  });

  it('shows the error when the draft could not be created', async () => {
    const host = runPage(mePage);
    host.initialize(everything);
    await host.flush();
    host.notify('ui/notifications/tool-result', {
      ...text({ error: 'Invalid recipient' }),
      isError: true,
    });
    await host.flush();
    expect(el(host, 'status').textContent).toBe('Invalid recipient');
    expect(el(host, 'open').hidden).toBe(true);
    expect(calls(host)).toEqual([]);
  });

  it('shows the draft when the model left it out of its own result', async () => {
    const host = runPage(mePage);
    host.initialize(everything);
    await host.flush();
    host.notify('ui/notifications/tool-input', { arguments: { excludeResponse: true } });
    host.notify('ui/notifications/tool-result', {
      ...text({ success: true }),
      structuredContent: draft,
    });
    await host.flush();
    host.answer('tools/call', text(read));
    await host.flush();
    expect(el(host, 'subject').textContent).toBe('Quarterly numbers');
    expect(el(host, 'body').textContent).toBe(read.body.content);
    expect(el(host, 'open').hidden).toBe(false);
  });

  it('says so when the result has no draft in it', async () => {
    const host = await open(mePage, { success: true });
    expect(el(host, 'status').textContent).toBe(
      'The result does not include the draft, so it is not shown here.'
    );
    expect(el(host, 'open').hidden).toBe(true);
  });

  it('shows manual guidance if the host cannot open the draft, and keeps the link for another try', async () => {
    const host = await open(mePage);
    el(host, 'open').click();
    host.answer('ui/open-link', { isError: true });
    await host.flush();
    expect(el(host, 'status').textContent).toBe('Could not open the draft in Outlook.');
    expect(el(host, 'manual').hidden).toBe(false);
    expect(el(host, 'open').hidden).toBe(false);

    el(host, 'open').click();
    host.answer('ui/open-link', {});
    await host.flush();
    expect(host.requests('ui/open-link')).toHaveLength(2);
    expect(el(host, 'status').textContent).toBe('');
    expect(el(host, 'manual').hidden).toBe(true);
    expect(names(host)).toEqual(['get-mail-message', 'list-mail-attachments']);
  });

  it('drops the note about a failed open on the next Send click', async () => {
    const host = await open(mePage);
    el(host, 'open').click();
    host.answer('ui/open-link', { isError: true });
    await host.flush();
    await clickSend(host, { ...read, changeKey: 'revision-2' });
    expect(el(host, 'status').textContent).toBe(
      'The draft or its attachments changed. Review them and press Send again.'
    );
    expect(el(host, 'manual').hidden).toBe(true);
  });

  const graphNotFound = {
    ...text({
      error:
        'Microsoft Graph API error: 404 Not Found - ' +
        JSON.stringify({
          error: {
            code: 'ErrorItemNotFound',
            message: 'The specified object was not found in the store.',
            innererror: {
              type: 'Microsoft.Mapi.MapiExceptionNotFound',
              message: 'MapiExceptionNotFound: GetPropertiesSpecific operation has failed',
            },
          },
        }),
    }),
    isError: true,
  };

  it.each([
    [
      'create-draft-email',
      'get-mail-message',
      'list-mail-attachments',
      'list-mail-folder-messages',
      'send-draft-message',
      '',
    ],
    [
      'create-shared-mailbox-draft',
      'get-shared-mailbox-message',
      'list-shared-mailbox-attachments',
      'list-shared-mailbox-folder-messages',
      'send-shared-mailbox-draft',
      'shared@example.com',
    ],
  ] as const)(
    'shows Sent when %s reopens after the draft left Drafts and is found in Sent Items',
    async (create, get, list, sentTool, send, userId) => {
      const internetMessageId = "<msg'1@example.com>";
      const createdDraft = { ...draft, internetMessageId };
      const sentMessage = {
        ...read,
        id: 'AAMkSent=',
        internetMessageId,
        isDraft: false,
      };
      const mailbox = userId ? { userId } : {};
      const root = userId ? '/users/shared%40example.com' : '/me';
      const graphRequest = vi
        .fn()
        .mockResolvedValueOnce({
          ...graphNotFound,
          _meta: { http_status: 404, error_code: 'ErrorItemNotFound' },
        })
        .mockResolvedValueOnce(text({ value: [sentMessage] }));
      const { client, page } = await connectPage(
        'mail-draft',
        create,
        `^(${create}|${get}|${list}|${sentTool}|${send})$`,
        { orgMode: true, multiAccount: true },
        { graphRequest, serialize: JSON.stringify } as unknown as GraphClient
      );
      try {
        const args = {
          ...mailbox,
          account: 'primary@example.com',
          body: { subject: draft.subject },
        };
        const host = await open(page, createdDraft, args, everything, null);
        const relay = async () => {
          const params = host.request('tools/call')!.params;
          const reply = await client.callTool(params);
          // Omit _meta to match hosts that strip it when forwarding to a view.
          host.answer('tools/call', { content: reply.content, isError: reply.isError });
          await host.flush();
          return params;
        };
        expect((await relay()).name).toBe(get);
        expect(el(host, 'status').textContent).toBe('Checking Sent Items...');
        const sentCall = await relay();
        expect(sentCall.name).toBe(sentTool);
        expect(sentCall.arguments).toMatchObject({
          ...mailbox,
          account: 'primary@example.com',
          mailFolderId: 'sentitems',
          filter: "internetMessageId eq '<msg''1@example.com>'",
          top: 1,
        });
        expect(graphRequest.mock.calls[1]?.[0]).toContain(
          root + '/mailFolders/sentitems/messages?'
        );
        expect(el(host, 'heading').textContent).toBe('Sent mail');
        expect(el(host, 'status').textContent).toBe('Sent.');
        expect(el(host, 'status').classList.contains('error')).toBe(false);
        expect(el(host, 'body').textContent).toBe(read.body.content);
        expect(el(host, 'fields').textContent).not.toContain('Saved draft revision');
        expect(el(host, 'send').hidden).toBe(true);
        expect(el(host, 'open').hidden).toBe(true);
        expect(el(host, 'attachments').hidden).toBe(true);
        expect(el(host, 'manual').hidden).toBe(true);
      } finally {
        await client.close();
      }
    }
  );

  it.each([
    [
      'no sent lookup tool is bound',
      false,
      { ...draft, internetMessageId: '<m@example.com>' },
      null,
    ],
    ['the draft has no internetMessageId', true, draft, null],
    [
      'Sent Items has no matching message',
      true,
      { ...draft, internetMessageId: '<m@example.com>' },
      text({ value: [] }),
    ],
    [
      'Sent Items returns a draft instead of a sent message',
      true,
      { ...draft, internetMessageId: '<m@example.com>' },
      text({ value: [{ ...read, internetMessageId: '<m@example.com>', isDraft: true }] }),
    ],
    [
      'Sent Items returns a message with a different internetMessageId',
      true,
      { ...draft, internetMessageId: '<m@example.com>' },
      text({ value: [{ ...read, internetMessageId: '<other@example.com>', isDraft: false }] }),
    ],
    [
      'Sent Items lookup fails',
      true,
      { ...draft, internetMessageId: '<m@example.com>' },
      { ...text({ error: 'Graph is busy' }), isError: true },
    ],
  ] as const)(
    'shows a clean gone state without Send or raw Graph JSON when 404 occurs and %s',
    async (_label, withSentTool, message, sentReply) => {
      const page = withSentTool
        ? await servedPage(
            'mail-draft',
            'create-draft-email',
            '^(create-draft-email|get-mail-message|list-mail-attachments|list-mail-folder-messages|send-draft-message)$'
          )
        : mePage;
      const host = await open(page, message, {}, everything, null);
      host.answer('tools/call', graphNotFound);
      await host.flush();
      if (sentReply !== null) {
        expect(host.request('tools/call')!.params.name).toBe('list-mail-folder-messages');
        host.answer('tools/call', sentReply);
        await host.flush();
      }
      expect(el(host, 'heading').textContent).toBe('Mail draft');
      expect(el(host, 'status').textContent).toBe(
        'This draft is no longer in Drafts. It may have been sent or deleted.'
      );
      expect(el(host, 'status').classList.contains('error')).toBe(false);
      expect(el(host, 'status').textContent).not.toContain('MapiExceptionNotFound');
      expect(el(host, 'send').hidden).toBe(true);
      expect(el(host, 'open').hidden).toBe(true);
      expect(el(host, 'attachments').hidden).toBe(true);
      expect(el(host, 'manual').hidden).toBe(true);
      expect(el(host, 'fields').textContent).not.toContain('Saved draft revision');
    }
  );

  it('confirms Sent on retry after a timed-out Send when the message is in Sent Items', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const internetMessageId = '<sent-after-timeout@example.com>';
    const page = await servedPage(
      'mail-draft',
      'create-draft-email',
      '^(create-draft-email|get-mail-message|list-mail-attachments|list-mail-folder-messages|send-draft-message)$'
    );
    const host = await open(page, { ...draft, internetMessageId }, {}, everything, {
      ...read,
      internetMessageId,
    });
    await clickSend(host, { ...read, internetMessageId });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(el(host, 'status').classList.contains('error')).toBe(true);

    el(host, 'send').click();
    host.answer('tools/call', graphNotFound);
    await host.flush();
    expect(host.request('tools/call')!.params.name).toBe('list-mail-folder-messages');
    host.answer(
      'tools/call',
      text({ value: [{ ...read, id: 'AAMkSent=', internetMessageId, isDraft: false }] })
    );
    await host.flush();
    expect(el(host, 'status').textContent).toBe('Sent.');
    expect(el(host, 'status').classList.contains('error')).toBe(false);
    expect(el(host, 'send').hidden).toBe(true);
    expect(sends(host)).toHaveLength(1);
  });

  it('summarizes verbose Graph JSON errors on transient failures while keeping retry available', async () => {
    const host = await open(mePage, draft, undefined, everything, null);
    host.answer('tools/call', {
      ...text({
        error:
          'Microsoft Graph API error: 503 Service Unavailable - ' +
          JSON.stringify({
            error: {
              code: 'ErrorServerBusy',
              message: 'The server cannot service this request right now.',
              innererror: { message: 'Huge internal trace' },
            },
          }),
      }),
      isError: true,
    });
    await host.flush();
    expect(el(host, 'status').textContent).toBe(
      'ErrorServerBusy: The server cannot service this request right now.'
    );
    expect(el(host, 'status').classList.contains('error')).toBe(true);
    expect(el(host, 'send').hidden).toBe(false);
    expect(el(host, 'send').disabled).toBe(false);
    expect(el(host, 'open').hidden).toBe(false);
  });

  it('handles 404 ErrorItemNotFound even when the host rejects tools/call as a JSON-RPC error', async () => {
    const internetMessageId = '<rejected-404@example.com>';
    const page = await servedPage(
      'mail-draft',
      'create-draft-email',
      '^(create-draft-email|get-mail-message|list-mail-attachments|list-mail-folder-messages|send-draft-message)$'
    );
    const host = await open(page, { ...draft, internetMessageId }, {}, everything, null);
    host.fail(
      'tools/call',
      'Microsoft Graph API error: 404 Not Found - {"error":{"code":"ErrorItemNotFound","message":"The specified object was not found in the store."}}\n'
    );
    await host.flush();
    expect(host.request('tools/call')!.params.name).toBe('list-mail-folder-messages');
    host.answer(
      'tools/call',
      text({ value: [{ ...read, id: 'AAMkSent=', internetMessageId, isDraft: false }] })
    );
    await host.flush();
    expect(el(host, 'status').textContent).toBe('Sent.');
    expect(el(host, 'status').classList.contains('error')).toBe(false);
    expect(el(host, 'send').hidden).toBe(true);
    expect(el(host, 'open').hidden).toBe(true);
  });
});

describe('file browser view', () => {
  const listing = {
    value: [
      {
        id: 'file-1',
        name: 'report.pdf',
        size: 2048,
        file: {},
        webUrl: 'https://contoso.sharepoint.com/report.pdf',
        parentReference: { driveId: 'drive-1', id: 'root-id', path: '/drive/root:' },
      },
      {
        id: 'folder-1',
        name: 'Docs',
        folder: { childCount: 3 },
        parentReference: { driveId: 'drive-1', id: 'root-id', path: '/drive/root:' },
      },
      {
        id: 'shortcut-1',
        name: 'Shared',
        remoteItem: {
          id: 'remote-folder',
          folder: { childCount: 1 },
          parentReference: { driveId: 'drive-2' },
        },
      },
    ],
    '@odata.nextLink':
      'https://graph.microsoft.com/v1.0/drives/drive-1/items/root/children?$skiptoken=abc',
  };
  let page: string;

  beforeAll(async () => {
    page = await servedPage('file-browser', 'list-folder-files', '^list-folder-files$');
  });

  async function open() {
    const host = runPage(page);
    host.initialize({ serverTools: {}, openLinks: {} });
    await host.flush();
    host.notify('ui/notifications/tool-input', {
      arguments: { driveId: 'drive-1', driveItemId: 'root', account: 'me@example.com' },
    });
    host.notify('ui/notifications/tool-result', text(listing));
    await host.flush();
    return host;
  }

  const rows = (host: ViewHost) =>
    [...el(host, 'items').walk()].filter((node) => node.className === 'row');

  it('lists folders first and opens one through the same tool', async () => {
    const host = await open();
    expect(rows(host).map((row) => row.title)).toEqual(['Docs', 'Shared', 'report.pdf']);
    rows(host)[0].click();
    expect(host.request('tools/call')!.params).toMatchObject({
      name: 'list-folder-files',
      arguments: {
        driveId: 'drive-1',
        driveItemId: 'folder-1',
        top: 100,
        account: 'me@example.com',
      },
    });
  });

  it('opens a shortcut on the drive it points to', async () => {
    const host = await open();
    rows(host)[1].click();
    expect(host.request('tools/call')!.params.arguments).toMatchObject({
      driveId: 'drive-2',
      driveItemId: 'remote-folder',
    });
  });

  it('loads the next page with the same arguments and the nextLink as skiptoken', async () => {
    const host = await open();
    el(host, 'more').click();
    expect(host.request('tools/call')!.params.arguments).toEqual({
      driveId: 'drive-1',
      driveItemId: 'root',
      account: 'me@example.com',
      skiptoken: listing['@odata.nextLink'],
    });
    host.answer('tools/call', text({ value: [{ id: 'f2', name: 'more.txt', file: {} }] }));
    await host.flush();
    expect(rows(host).map((row) => row.title)).toEqual([
      'Docs',
      'Shared',
      'report.pdf',
      'more.txt',
    ]);
    expect(el(host, 'more').hidden).toBe(true);
  });

  it('opens a file in the browser through the host', async () => {
    const host = await open();
    rows(host)[2].click();
    expect(host.request('ui/open-link')!.params).toEqual({
      url: 'https://contoso.sharepoint.com/report.pdf',
    });
  });
});

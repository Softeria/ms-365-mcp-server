import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../src/cli.js';
import type { GraphClient } from '../src/graph-client.js';
import { registerGraphTools, UTILITY_TOOLS } from '../src/graph-tools.js';

vi.mock('../src/cli.js', () => {
  const parseArgsMock = vi.fn();
  return {
    parseArgs: parseArgsMock,
  };
});

vi.mock('../src/generated/client-beta.js', () => ({ api: { endpoints: [] } }));
vi.mock('../src/generated/client.js', () => {
  return {
    api: {
      endpoints: [
        {
          alias: 'list-mail-messages',
          method: 'get',
          path: '/me/messages',
          parameters: [],
        },
        {
          alias: 'send-mail',
          method: 'post',
          path: '/me/sendMail',
          parameters: [],
        },
        {
          alias: 'delete-mail-message',
          method: 'delete',
          path: '/me/messages/{message-id}',
          parameters: [],
        },
        {
          alias: 'get-schedule',
          method: 'post',
          path: '/me/calendar/getSchedule',
          parameters: [],
        },
        {
          alias: 'update-mail-folder',
          method: 'patch',
          path: '/me/mailFolders/{mailFolder-id}',
          parameters: [],
        },
      ],
    },
  };
});

vi.mock('../src/logger.js', () => {
  return {
    default: {
      info: vi.fn(),
      error: vi.fn(),
    },
  };
});

describe('Read-Only Mode', () => {
  let mockServer: { registerTool: ReturnType<typeof vi.fn> };

  const utilityNames = new Set(UTILITY_TOOLS.map((t) => t.name));
  const registeredNames = () =>
    mockServer.registerTool.mock.calls.map((call: unknown[]) => call[0] as string);
  const graphToolNames = () => registeredNames().filter((name) => !utilityNames.has(name));
  const utilityToolNames = () => registeredNames().filter((name) => utilityNames.has(name));

  beforeEach(() => {
    vi.clearAllMocks();

    delete process.env.READ_ONLY;

    mockServer = {
      registerTool: vi.fn(),
    };
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('should respect --read-only flag from CLI', () => {
    vi.mocked(parseArgs).mockReturnValue({ readOnly: true } as ReturnType<typeof parseArgs>);

    const options = parseArgs();
    expect(options.readOnly).toBe(true);

    registerGraphTools(mockServer, {} as GraphClient, { readOnly: options.readOnly });

    // 1 GET graph endpoint; parse-teams-url + download-bytes +
    // download-bytes-to-file + get-download-url + read-mail-text utilities
    expect(graphToolNames()).toHaveLength(1);
    expect(utilityToolNames()).toHaveLength(5);

    const toolCalls = mockServer.registerTool.mock.calls.map((call: unknown[]) => call[0]);
    expect(toolCalls).toContain('list-mail-messages');
    expect(toolCalls).not.toContain('send-mail');
    expect(toolCalls).not.toContain('delete-mail-message');
  });

  it('should register all endpoints when not in read-only mode', () => {
    vi.mocked(parseArgs).mockReturnValue({ readOnly: false } as ReturnType<typeof parseArgs>);

    const options = parseArgs();
    expect(options.readOnly).toBe(false);

    registerGraphTools(mockServer, {} as GraphClient, { readOnly: options.readOnly });

    // 4 mocked endpoints (get-schedule skipped: workScopes only, no orgMode) + utilities
    // (parse-teams-url, download-bytes, download-bytes-to-file, get-download-url,
    // get-upload-url, read-mail-text)
    expect(graphToolNames()).toHaveLength(4);
    expect(utilityToolNames()).toHaveLength(6);

    const toolCalls = mockServer.registerTool.mock.calls.map((call: unknown[]) => call[0]);
    expect(toolCalls).toContain('list-mail-messages');
    expect(toolCalls).toContain('send-mail');
    expect(toolCalls).toContain('delete-mail-message');
    expect(toolCalls).toContain('update-mail-folder');
  });

  it('should allow POST endpoints with readOnly: true in endpoints.json in read-only mode', () => {
    // get-schedule is a POST endpoint with "readOnly": true in endpoints.json,
    // but it only has workScopes so orgMode must be enabled for it to be considered.
    const readOnly = true;
    const enabledToolsPattern = undefined;
    const orgMode = true;

    registerGraphTools(mockServer, {} as GraphClient, {
      readOnly,
      enabledTools: enabledToolsPattern,
      orgMode,
    });

    const toolCalls = mockServer.registerTool.mock.calls.map((call: unknown[]) => call[0]);

    // GET endpoint should be registered
    expect(toolCalls).toContain('list-mail-messages');
    // POST endpoint with readOnly: true should be registered
    expect(toolCalls).toContain('get-schedule');
    // Regular POST endpoint (no readOnly flag) should still be skipped
    expect(toolCalls).not.toContain('send-mail');
    // DELETE endpoint should still be skipped
    expect(toolCalls).not.toContain('delete-mail-message');
    // PATCH endpoint should still be skipped (readOnly bypass is POST-only)
    expect(toolCalls).not.toContain('update-mail-folder');

    // 2 graph tools (list-mail-messages + get-schedule) + utilities
    // (parse-teams-url, download-bytes, download-bytes-to-file, get-download-url,
    // read-mail-text)
    expect(graphToolNames()).toHaveLength(2);
    expect(utilityToolNames()).toHaveLength(5);
  });

  it('reports a readOnly POST endpoint as read-only, not destructive, in its hints', () => {
    // get-schedule is a POST with readOnly: true; its hints should reflect that it
    // is a read-only query rather than being derived from the POST verb alone.
    registerGraphTools(mockServer, {} as GraphClient, { orgMode: true });

    const annotationsFor = (alias: string) => {
      const call = mockServer.registerTool.mock.calls.find((c: unknown[]) => c[0] === alias);
      expect(call, `${alias} should be registered`).toBeDefined();
      return (call![1] as { annotations: { readOnlyHint: boolean; destructiveHint: boolean } })
        .annotations;
    };

    const getSchedule = annotationsFor('get-schedule');
    expect(getSchedule.readOnlyHint).toBe(true);
    expect(getSchedule.destructiveHint).toBe(false);

    // A regular POST (no readOnly flag) stays destructive.
    const deleteMail = annotationsFor('delete-mail-message');
    expect(deleteMail.readOnlyHint).toBe(false);
    expect(deleteMail.destructiveHint).toBe(true);
  });

  it('should block PATCH and DELETE endpoints in read-only mode regardless of readOnly flag', () => {
    // The readOnly: true bypass in endpoints.json only applies to POST methods.
    // PATCH and DELETE must always be blocked in read-only mode.
    const readOnly = true;
    const enabledToolsPattern = undefined;
    const orgMode = true;

    registerGraphTools(mockServer, {} as GraphClient, {
      readOnly,
      enabledTools: enabledToolsPattern,
      orgMode,
    });

    const toolCalls = mockServer.registerTool.mock.calls.map((call: unknown[]) => call[0]);

    // PATCH is always blocked in read-only mode
    expect(toolCalls).not.toContain('update-mail-folder');
    // DELETE is always blocked in read-only mode
    expect(toolCalls).not.toContain('delete-mail-message');
  });
});

import { McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { GraphClient } from '../src/graph-client.js';
import { registerGraphTools } from '../src/graph-tools.js';
import {
  assertDefaultTimezoneValid,
  getDefaultTimezone,
  isIanaTimezone,
} from '../src/lib/default-timezone.js';
import { getTimezoneParamDescription } from '../src/lib/param-descriptions.js';

vi.mock('../src/logger.js', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

// get-schedule is the tool from #860: its body already carries a timeZone, so models leave
// the timezone param out. list-mail-messages has no timezone support.
const TOOLS = ['get-calendar-view', 'get-schedule', 'list-mail-messages'];

function setup() {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  const registerTool = vi.spyOn(server, 'registerTool');
  const graphRequest = vi.fn().mockResolvedValue({
    content: [{ type: 'text', text: JSON.stringify({ value: [] }) }],
  });
  registerGraphTools(server, { graphRequest } as unknown as GraphClient, {
    enabledTools: `^(${TOOLS.join('|')})$`,
    orgMode: true,
  });
  const registered = (toolName: string) => {
    const call = registerTool.mock.calls.find((c) => c[0] === toolName);
    expect(call).toBeDefined();
    return {
      schema: (call![1] as { inputSchema: z.AnyZodObject }).inputSchema.shape as Record<
        string,
        z.ZodTypeAny
      >,
      handler: call![call!.length - 1] as (params: Record<string, unknown>) => Promise<unknown>,
    };
  };
  const preferOf = (call = 0): string | undefined =>
    graphRequest.mock.calls[call][1].headers.Prefer;
  return { registered, preferOf };
}

const VIEW = {
  startDateTime: '2026-09-25T00:00:00+02:00',
  endDateTime: '2026-09-26T00:00:00+02:00',
};

describe('MS365_MCP_DEFAULT_TIMEZONE', () => {
  afterEach(() => {
    delete process.env.MS365_MCP_DEFAULT_TIMEZONE;
  });

  it('is sent when a calendar call names no timezone', async () => {
    process.env.MS365_MCP_DEFAULT_TIMEZONE = 'Europe/Zurich';
    const { registered, preferOf } = setup();

    await registered('get-calendar-view').handler(VIEW);
    await registered('get-schedule').handler({
      body: {
        Schedules: ['adelev@contoso.com'],
        StartTime: { dateTime: '2026-09-25T08:00:00', timeZone: 'America/New_York' },
        EndTime: { dateTime: '2026-09-25T18:00:00', timeZone: 'America/New_York' },
      },
    });

    expect(preferOf(0)).toContain('outlook.timezone="Europe/Zurich"');
    expect(preferOf(1)).toContain('outlook.timezone="Europe/Zurich"');
  });

  it('gives way to a timezone in the call', async () => {
    process.env.MS365_MCP_DEFAULT_TIMEZONE = 'Europe/Zurich';
    const { registered, preferOf } = setup();

    await registered('get-calendar-view').handler({ ...VIEW, timezone: 'Asia/Tokyo' });

    expect(preferOf()).toContain('outlook.timezone="Asia/Tokyo"');
    expect(preferOf()).not.toContain('Europe/Zurich');
  });

  it('leaves tools without timezone support alone', async () => {
    process.env.MS365_MCP_DEFAULT_TIMEZONE = 'Europe/Zurich';
    const { registered, preferOf } = setup();

    await registered('list-mail-messages').handler({});

    expect(preferOf() ?? '').not.toContain('outlook.timezone');
  });

  it.each([undefined, '', '   '])('sends no timezone when it is %j', async (value) => {
    if (value !== undefined) process.env.MS365_MCP_DEFAULT_TIMEZONE = value;
    const { registered, preferOf } = setup();

    await registered('get-calendar-view').handler(VIEW);

    expect(preferOf() ?? '').not.toContain('outlook.timezone');
  });

  it.each(['', '   ', true, {}])(
    'falls back to the default when the call passes %j',
    async (value) => {
      process.env.MS365_MCP_DEFAULT_TIMEZONE = 'Europe/Zurich';
      const { registered, preferOf } = setup();

      await registered('get-calendar-view').handler({ ...VIEW, timezone: value });

      expect(preferOf()).toContain('outlook.timezone="Europe/Zurich"');
    }
  );

  it('tells the model which zone it gets without the param', () => {
    const description = () => setup().registered('get-calendar-view').schema.timezone.description;

    process.env.MS365_MCP_DEFAULT_TIMEZONE = 'Europe/Zurich';
    expect(description()).toContain('times are returned in Europe/Zurich.');
    expect(getTimezoneParamDescription()).toBe(description());

    delete process.env.MS365_MCP_DEFAULT_TIMEZONE;
    expect(description()).toContain('times are returned in UTC.');
  });

  // US/Pacific is an alias, which Graph takes
  it.each(['Europe/Zurich', 'America/Argentina/Buenos_Aires', 'Etc/GMT+1', 'US/Pacific', 'UTC'])(
    'accepts %s',
    (zone) => {
      process.env.MS365_MCP_DEFAULT_TIMEZONE = ` ${zone} `;
      expect(() => assertDefaultTimezoneValid()).not.toThrow();
      expect(getDefaultTimezone()).toBe(zone);
    }
  );

  // Names Graph answers 400 to, a Windows name that cannot be checked locally, and values
  // that must never reach the header built from the zone
  it.each([
    'Nope/Zone',
    'CET',
    'PST',
    'us/pacific',
    'W. Europe Standard Time',
    '+01:00',
    'Europe/Zurich"',
    'Europe/Zurich\r\nX: y',
  ])('refuses %j', (zone) => {
    process.env.MS365_MCP_DEFAULT_TIMEZONE = zone;
    expect(isIanaTimezone(zone)).toBe(false);
    expect(() => assertDefaultTimezoneValid()).toThrow('not an IANA time zone name');
    expect(getDefaultTimezone()).toBeUndefined();
  });

  it.each(['europe/zurich', 'EUROPE/ZURICH', 'utc'])(
    'refuses %s and names the right case',
    (zone) => {
      process.env.MS365_MCP_DEFAULT_TIMEZONE = zone;
      expect(() => assertDefaultTimezoneValid()).toThrow(
        /case-sensitive: use (Europe\/Zurich|UTC)\./
      );
      expect(getDefaultTimezone()).toBeUndefined();
    }
  );
});

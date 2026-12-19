import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { GraphClient } from '../src/graph-client.js';
import { registerGraphTools, UTILITY_TOOLS } from '../src/graph-tools.js';

vi.mock('../src/logger.js', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('../src/generated/client-beta.js', () => ({ api: { endpoints: [] } }));
vi.mock('../src/generated/client.js', () => ({
  api: {
    endpoints: [
      {
        alias: 'get-calendar-view',
        method: 'get',
        path: '/me/calendarView',
        description: 'The calendar view for the calendar.',
        parameters: [
          { name: 'startDateTime', wireName: 'startDateTime', type: 'Query', schema: z.string() },
          { name: 'endDateTime', wireName: 'endDateTime', type: 'Query', schema: z.string() },
          { name: 'top', wireName: '$top', type: 'Query', schema: z.number().int().optional() },
          { name: 'skip', wireName: '$skip', type: 'Query', schema: z.number().int().optional() },
          {
            name: 'select',
            wireName: '$select',
            type: 'Query',
            schema: z.array(z.string()).optional(),
          },
          {
            name: 'orderby',
            wireName: '$orderby',
            type: 'Query',
            schema: z.array(z.string()).optional(),
          },
          { name: 'filter', wireName: '$filter', type: 'Query', schema: z.string().optional() },
          {
            name: 'expand',
            wireName: '$expand',
            type: 'Query',
            schema: z.array(z.string()).optional(),
          },
        ],
      },
      {
        alias: 'get-specific-calendar-view',
        method: 'get',
        path: '/me/calendars/:calendarId/calendarView',
        description: 'The calendar view for a specific calendar.',
        parameters: [
          { name: 'calendarId', type: 'Path', schema: z.string() },
          { name: 'startDateTime', wireName: 'startDateTime', type: 'Query', schema: z.string() },
          { name: 'endDateTime', wireName: 'endDateTime', type: 'Query', schema: z.string() },
          { name: 'top', wireName: '$top', type: 'Query', schema: z.number().int().optional() },
          { name: 'skip', wireName: '$skip', type: 'Query', schema: z.number().int().optional() },
          {
            name: 'select',
            wireName: '$select',
            type: 'Query',
            schema: z.array(z.string()).optional(),
          },
          {
            name: 'orderby',
            wireName: '$orderby',
            type: 'Query',
            schema: z.array(z.string()).optional(),
          },
          { name: 'filter', wireName: '$filter', type: 'Query', schema: z.string().optional() },
          {
            name: 'expand',
            wireName: '$expand',
            type: 'Query',
            schema: z.array(z.string()).optional(),
          },
        ],
      },
      {
        alias: 'list-calendar-event-instances',
        method: 'get',
        path: '/me/calendars/:calendarId/events/:eventId/instances',
        description: 'Expand recurring event instances.',
        parameters: [
          { name: 'calendarId', type: 'Path', schema: z.string() },
          { name: 'eventId', type: 'Path', schema: z.string() },
          { name: 'startDateTime', wireName: 'startDateTime', type: 'Query', schema: z.string() },
          { name: 'endDateTime', wireName: 'endDateTime', type: 'Query', schema: z.string() },
        ],
      },
    ],
  },
}));

describe('Calendar View Tools', () => {
  let mockServer: { registerTool: ReturnType<typeof vi.fn> };
  let mockGraphClient: GraphClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockServer = { registerTool: vi.fn() };
    mockGraphClient = {
      graphRequest: vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: JSON.stringify({ value: [] }) }],
      }),
    } as unknown as GraphClient;
  });

  function getToolHandler(toolName: string) {
    registerGraphTools(mockServer, mockGraphClient);
    const call = mockServer.registerTool.mock.calls.find((c: unknown[]) => c[0] === toolName);
    expect(call).toBeDefined();
    return call![call!.length - 1] as (params: Record<string, unknown>) => Promise<unknown>;
  }

  describe('tool registration', () => {
    it('should register all three calendar view/instances tools', () => {
      registerGraphTools(mockServer, mockGraphClient);

      const toolNames = mockServer.registerTool.mock.calls.map((call: unknown[]) => call[0]);
      expect(toolNames).toContain('get-calendar-view');
      expect(toolNames).toContain('get-specific-calendar-view');
      expect(toolNames).toContain('list-calendar-event-instances');
    });

    it('should include timezone parameter for calendar view tools', () => {
      registerGraphTools(mockServer, mockGraphClient);

      for (const call of mockServer.registerTool.mock.calls) {
        const toolName = call[0] as string;
        const paramSchema = (call[1] as { inputSchema: z.AnyZodObject }).inputSchema
          .shape as Record<string, z.ZodTypeAny>;

        if (
          [
            'get-calendar-view',
            'get-specific-calendar-view',
            'list-calendar-event-instances',
          ].includes(toolName)
        ) {
          expect(paramSchema).toHaveProperty('timezone');
        }
      }
    });

    it('should include expandExtendedProperties parameter for calendar view tools', () => {
      registerGraphTools(mockServer, mockGraphClient);

      for (const call of mockServer.registerTool.mock.calls) {
        const toolName = call[0] as string;
        const paramSchema = (call[1] as { inputSchema: z.AnyZodObject }).inputSchema
          .shape as Record<string, z.ZodTypeAny>;

        if (
          [
            'get-calendar-view',
            'get-specific-calendar-view',
            'list-calendar-event-instances',
          ].includes(toolName)
        ) {
          expect(paramSchema).toHaveProperty('expandExtendedProperties');
        }
      }
    });

    it('should include fetchAllPages parameter for GET tools', () => {
      registerGraphTools(mockServer, mockGraphClient);

      // Utilities and read-only POST query tools are not GET Graph endpoints
      const skip = new Set([...UTILITY_TOOLS.map((t) => t.name), 'copilot-retrieve']);
      const calls = mockServer.registerTool.mock.calls.filter(
        (call: unknown[]) => !skip.has(call[0] as string)
      );
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        const paramSchema = (call[1] as { inputSchema: z.AnyZodObject }).inputSchema
          .shape as Record<string, z.ZodTypeAny>;
        expect(paramSchema).toHaveProperty('fetchAllPages');
      }
    });

    it('should append llmTip to tool descriptions', () => {
      registerGraphTools(mockServer, mockGraphClient);

      for (const call of mockServer.registerTool.mock.calls) {
        const toolName = call[0] as string;
        const description = (call[1] as { description: string }).description;

        if (toolName === 'get-calendar-view') {
          expect(description).toContain('TIP:');
          expect(description).toContain('recurring event instances');
        }
        if (toolName === 'get-specific-calendar-view') {
          expect(description).toContain('TIP:');
          expect(description).toContain('recurring event instances');
        }
        if (toolName === 'list-calendar-event-instances') {
          expect(description).toContain('TIP:');
          expect(description).toContain('startDateTime and endDateTime');
        }
      }
    });
  });

  describe('tool execution', () => {
    it('should call graphRequest with correct path for specific calendar view', async () => {
      const handler = getToolHandler('get-specific-calendar-view');

      await handler({
        calendarId: 'cal-abc-123',
        startDateTime: '2024-01-01T00:00:00Z',
        endDateTime: '2024-01-31T23:59:59Z',
      });

      expect(mockGraphClient.graphRequest).toHaveBeenCalledWith(
        expect.stringContaining('/me/calendars/cal-abc-123/calendarView'),
        expect.objectContaining({ method: 'GET' })
      );

      // Verify startDateTime and endDateTime are in the path as query params
      const calledPath = (mockGraphClient.graphRequest as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as string;
      expect(calledPath).toContain('startDateTime=2024-01-01T00%3A00%3A00Z');
      expect(calledPath).toContain('endDateTime=2024-01-31T23%3A59%3A59Z');
    });

    it('should set timezone header when timezone param is provided', async () => {
      const handler = getToolHandler('get-specific-calendar-view');

      await handler({
        calendarId: 'cal-abc-123',
        startDateTime: '2024-01-01T00:00:00Z',
        endDateTime: '2024-01-31T23:59:59Z',
        timezone: 'Australia/Sydney',
      });

      expect(mockGraphClient.graphRequest).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            Prefer: expect.stringContaining('outlook.timezone="Australia/Sydney"'),
          }),
        })
      );
    });

    it('should add $expand for extended properties when requested', async () => {
      const handler = getToolHandler('get-specific-calendar-view');

      await handler({
        calendarId: 'cal-abc-123',
        startDateTime: '2024-01-01T00:00:00Z',
        endDateTime: '2024-01-31T23:59:59Z',
        expandExtendedProperties: true,
      });

      const calledPath = (mockGraphClient.graphRequest as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as string;
      expect(calledPath).toContain('$expand=singleValueExtendedProperties');
    });

    it('should append to existing $expand when expandExtendedProperties is set', async () => {
      const handler = getToolHandler('get-specific-calendar-view');

      await handler({
        calendarId: 'cal-abc-123',
        startDateTime: '2024-01-01T00:00:00Z',
        endDateTime: '2024-01-31T23:59:59Z',
        expand: ['extensions'],
        expandExtendedProperties: true,
      });

      const calledPath = (mockGraphClient.graphRequest as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as string;
      expect(calledPath).toContain('$expand=extensions,singleValueExtendedProperties');
    });

    it('should pass $top query parameter when provided', async () => {
      const handler = getToolHandler('get-specific-calendar-view');

      await handler({
        calendarId: 'cal-abc-123',
        startDateTime: '2024-01-01T00:00:00Z',
        endDateTime: '2024-01-31T23:59:59Z',
        top: 50,
      });

      const calledPath = (mockGraphClient.graphRequest as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as string;
      expect(calledPath).toContain('$top=50');
    });

    describe('$filter on subject', () => {
      async function sentFilter(toolName: string, filter: string, extra = {}) {
        const handler = getToolHandler(toolName);
        await handler({
          startDateTime: '2024-01-01T00:00:00Z',
          endDateTime: '2024-01-31T23:59:59Z',
          filter,
          ...extra,
        });
        const calledPath = (mockGraphClient.graphRequest as ReturnType<typeof vi.fn>).mock
          .calls[0][0] as string;
        return new URL(calledPath, 'https://graph.example').searchParams.get('$filter');
      }

      // Graph answers 500 when an event of the window has a null subject
      it.each([
        "contains(subject,'budget')",
        "startswith(Subject,'budget')",
        "subject eq 'budget'",
        "isCancelled eq false and contains(subject,'budget')",
        "contains(subject,'a') or contains(subject,'b')",
      ])('should lead %s with subject ne null', async (filter) => {
        expect(await sentFilter('get-calendar-view', filter)).toBe(
          `subject ne null and (${filter})`
        );
      });

      it('should guard the view of a specific calendar too', async () => {
        const filter = "contains(subject,'budget')";
        expect(
          await sentFilter('get-specific-calendar-view', filter, { calendarId: 'cal-abc-123' })
        ).toBe(`subject ne null and (${filter})`);
      });

      it.each([
        'isCancelled eq false',
        "categories/any(c:c eq 'subject')",
        "subject ne null and contains(subject,'budget')",
        'subject eq null',
      ])('should send %s as written', async (filter) => {
        expect(await sentFilter('get-calendar-view', filter)).toBe(filter);
      });
    });

    it('should call graphRequest with correct path for event instances', async () => {
      const handler = getToolHandler('list-calendar-event-instances');

      await handler({
        calendarId: 'cal-abc-123',
        eventId: 'event-xyz-456',
        startDateTime: '2024-01-01T00:00:00Z',
        endDateTime: '2024-12-31T23:59:59Z',
      });

      expect(mockGraphClient.graphRequest).toHaveBeenCalledWith(
        expect.stringContaining('/me/calendars/cal-abc-123/events/event-xyz-456/instances'),
        expect.objectContaining({ method: 'GET' })
      );
    });
  });
});

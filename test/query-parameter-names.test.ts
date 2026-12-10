import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Zodios } from '../src/generated/hack.js';
import type { Endpoint, ToolParameter } from '../src/generated/endpoint-types.js';
import {
  findQueryParameter,
  missingQueryOption,
  specQueryOptions,
  withSkiptoken,
} from '../src/lib/query-parameter-schema.js';

const query = (name: string, wireName: string): ToolParameter => ({
  name,
  wireName,
  type: 'Query',
  schema: z.string().optional(),
});

describe('hack.ts parameter names', () => {
  const generated: Endpoint[] = [
    {
      method: 'get',
      path: '/me/things/:thingId',
      alias: 'get-thing',
      requestFormat: 'json',
      response: z.any(),
      parameters: [
        { name: '$select', type: 'Query', schema: z.string().optional() },
        { name: 'startDateTime', type: 'Query', schema: z.string().optional() },
        { name: 'If-Match', type: 'Header', schema: z.string().optional() },
      ],
    },
  ];

  it('shows the name without $ and keeps the spec name for the request', () => {
    const [tool] = new Zodios(generated).endpoints;
    expect(tool.parameters.map((p) => [p.name, p.wireName])).toEqual([
      ['select', '$select'],
      ['startDateTime', 'startDateTime'],
      ['If-Match', 'If-Match'],
      ['thingId', 'thingId'],
    ]);
  });

  it('leaves the generated endpoints as they were', () => {
    new Zodios(generated);
    expect(generated[0].parameters![0].name).toBe('$select');
  });
});

describe('query parameter lookup', () => {
  const params = [query('top', '$top'), query('startDateTime', 'startDateTime')];

  it('finds a query parameter by either name, in any case', () => {
    for (const name of ['top', '$top', 'TOP', '$Top']) {
      expect(findQueryParameter(params, name)?.wireName, name).toBe('$top');
    }
    expect(findQueryParameter(params, 'startdatetime')?.wireName).toBe('startDateTime');
  });

  it('does not take $ on a plain name, or a doubled $', () => {
    expect(findQueryParameter(params, '$startDateTime')).toBeUndefined();
    expect(findQueryParameter(params, '$$top')).toBeUndefined();
  });

  it('adds the skiptoken cursor once', () => {
    const withCursor = withSkiptoken(params);
    expect(findQueryParameter(withCursor, 'skiptoken')?.wireName).toBe('$skiptoken');
    expect(withSkiptoken(withCursor)).toBe(withCursor);
  });

  it('names the option a tool lacks: a spec option, or any other $ name', () => {
    const options = [query('top', '$top')];
    expect(missingQueryOption(options, 'TOP')?.wireName).toBe('$top');
    expect(missingQueryOption(options, '$TOP')).toBe(options[0]);
    expect(missingQueryOption(options, '$format')).toMatchObject({
      name: 'format',
      wireName: '$format',
      type: 'Query',
    });
    expect(missingQueryOption(options, '$$top')?.wireName).toBe('$$top');
    expect(missingQueryOption(options, 'format')).toBeUndefined();
  });

  it('collects each $ option the spec declares once, and nothing else', () => {
    const options = specQueryOptions([
      { parameters: [query('top', '$top'), query('startDateTime', 'startDateTime')] },
      { parameters: [query('top', '$top'), query('select', '$select')] },
      { parameters: [{ ...query('Body', 'body'), type: 'Body' }] },
    ]);
    expect(options.map((p) => p.wireName)).toEqual(['$top', '$select']);
  });
});

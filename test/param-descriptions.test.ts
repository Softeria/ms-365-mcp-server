import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getFetchAllPagesParamDescription,
  getODataParamDescription,
  isQueryParamSupported,
} from '../src/lib/param-descriptions.js';

describe('query param descriptions follow the endpoint queryParams', () => {
  // The $top text depends on it, so no test reads whatever the shell has set
  const pagination = process.env.MS365_MCP_ALLOW_PAGINATION;
  beforeEach(() => {
    delete process.env.MS365_MCP_ALLOW_PAGINATION;
  });
  afterEach(() => {
    if (pagination === undefined) delete process.env.MS365_MCP_ALLOW_PAGINATION;
    else process.env.MS365_MCP_ALLOW_PAGINATION = pagination;
  });

  // The text every tool without queryParams got before descriptions were derived from them
  const unrestricted: Record<string, string> = {
    filter:
      'OData filter expression. Add $count=true for advanced filters (flag/flagStatus, contains()). Cannot combine with $search.',
    search:
      'KQL search query in one pair of double quotes; directory (users/groups) instead quotes each clause with no outer pair. Cannot combine with $filter.',
    expand:
      'Navigation properties to inline, e.g. attachments on a message or event. Only navigation properties can be expanded: expanding a non-navigation property such as a message body fails with "Parsing OData Select and Expand failed". Request ordinary fields with $select instead. Some APIs accept only one relationship per request, so prefer a single value. Some relationships support nested selection, e.g. children($select=id,name).',
    top: "Page size (Graph $top). Start small (e.g. 5–15) so responses fit the model context; raise only if needed. Use $select to return fewer fields per item. For every row, use fetchAllPages; $top is then each page's size, not a limit, so raise it to need fewer requests.",
    skip: 'Items to skip for pagination. Not supported with $search.',
  };

  it.each(Object.entries(unrestricted))(
    'keeps the full %s text without queryParams',
    (name, text) => {
      expect(getODataParamDescription(name)).toBe(text);
      expect(getODataParamDescription(name, {})).toBe(text);
    }
  );

  it('drops only the sentences about options the endpoint leaves out', () => {
    const config = { queryParams: ['top', 'skip', 'filter', 'expand'] };
    expect(getODataParamDescription('filter', config)).toBe('OData filter expression.');
    expect(getODataParamDescription('skip', config)).toBe('Items to skip for pagination.');
    expect(getODataParamDescription('top', config)).not.toContain('$select');
    expect(getODataParamDescription('expand', config)).not.toContain('Request ordinary fields');
    expect(getODataParamDescription('expand', config)).toContain('children($select=id,name)');
    expect(getODataParamDescription('search', { queryParams: ['search'] })).not.toContain(
      '$filter'
    );
  });

  const head =
    'Follow @odata.nextLink and merge up to 7 pages into one response. Use when the answer needs every item (totals, grouping)';
  const large = ': the merge can be large.';

  it('words the fetchAllPages advice from what the endpoint takes', () => {
    expect(getFetchAllPagesParamDescription(7)).toBe(
      `${head}, always with $select/$filter${large} For a plain count, use $count=true with $top=1 instead.`
    );
    expect(getFetchAllPagesParamDescription(7, { queryParams: ['top', 'filter'] })).toBe(
      `${head}, always with $filter${large}`
    );
    expect(getFetchAllPagesParamDescription(7, { queryParams: ['select', 'count'] })).toBe(
      `${head}, always with $select${large} For a plain count, use $count=true instead.`
    );
    expect(getFetchAllPagesParamDescription(7, { queryParams: ['top', 'skiptoken'] })).toBe(
      `${head}${large}`
    );
  });

  // A missing queryParams reads as "takes everything", and the text sits on single-item
  // GETs too, so $count must not be offered where the tool has no such parameter.
  it('names only the options the tool has among its parameters', () => {
    expect(getFetchAllPagesParamDescription(7, undefined, ['message-id', 'select'])).toBe(
      `${head}, always with $select${large}`
    );
    expect(getFetchAllPagesParamDescription(7, undefined, ['$top', '$Filter', '$count'])).toBe(
      `${head}, always with $filter${large} For a plain count, use $count=true with $top=1 instead.`
    );
    expect(
      getFetchAllPagesParamDescription(7, { queryParams: ['filter'] }, ['filter', 'count'])
    ).toBe(`${head}, always with $filter${large}`);
  });

  it('adds the header directory collections need for $count', () => {
    expect(
      getFetchAllPagesParamDescription(7, undefined, ['top', 'select', 'count', 'ConsistencyLevel'])
    ).toBe(
      `${head}, always with $select${large} For a plain count, use $count=true with $top=1 and ConsistencyLevel: eventual instead.`
    );
  });

  // The name filter runs after Graph counts, so @odata.count is not the answer there
  it('offers no plain count on a tool with a name filter', () => {
    expect(getFetchAllPagesParamDescription(7, { nameFilter: true }, ['top', 'count'])).toBe(
      `${head}${large}`
    );
  });

  it('keeps the $top advice on nextLink while pagination is disabled', () => {
    process.env.MS365_MCP_ALLOW_PAGINATION = 'false';
    expect(getODataParamDescription('top')).toBe(
      'Page size (Graph $top). Start small (e.g. 5–15) so responses fit the model context; raise only if needed. Use $select to return fewer fields per item. For more rows, use @odata.nextLink from the response instead of a very large $top.'
    );
  });

  it('matches queryParams names case-insensitively, as the bare lowercase name', () => {
    const config = { queryParams: ['startDateTime', 'skiptoken'] };
    expect(isQueryParamSupported(config, 'startdatetime')).toBe(true);
    expect(isQueryParamSupported(config, 'top')).toBe(false);
    expect(isQueryParamSupported(undefined, 'top')).toBe(true);
  });
});

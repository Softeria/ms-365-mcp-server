import { z } from 'zod';
import type { ToolParameter } from '../generated/endpoint-types.js';
import {
  getODataParamDescription,
  isQueryParamSupported,
  type QueryParamConfig,
} from './param-descriptions.js';

// Our paging cursor. No spec declares it, so its Graph name is ours to keep
const SKIPTOKEN_PARAMETER: ToolParameter = {
  name: 'skiptoken',
  wireName: '$skiptoken',
  type: 'Query',
  schema: z.string().optional(),
};

/** A tool's parameters, plus the skiptoken cursor unless the spec has one. */
export function withSkiptoken(parameters: ToolParameter[]): ToolParameter[] {
  return parameters.some((p) => p.name === SKIPTOKEN_PARAMETER.name)
    ? parameters
    : [...parameters, SKIPTOKEN_PARAMETER];
}

/**
 * The OData options ($top, $select...) the spec declares on any operation, one of each.
 * A tool without one refuses it by name instead of dropping it unseen; see missingQueryOption.
 */
export function specQueryOptions(
  endpoints: Array<{ parameters?: ToolParameter[] }>
): ToolParameter[] {
  const options = new Map<string, ToolParameter>();
  for (const p of endpoints.flatMap((e) => e.parameters ?? [])) {
    if (p.type !== 'Query') continue;
    const key = p.wireName.toLowerCase();
    if (key.startsWith('$') && !options.has(key)) options.set(key, p);
  }
  return [...options.values()];
}

/** The query parameter a caller or endpoints.json means: the tool's name or Graph's, any case. */
export function findQueryParameter(
  parameters: ToolParameter[],
  name: string
): ToolParameter | undefined {
  const lower = name.toLowerCase();
  return parameters.find(
    (p) =>
      p.type === 'Query' && (p.name.toLowerCase() === lower || p.wireName.toLowerCase() === lower)
  );
}

/**
 * The option a caller asked for that its tool lacks: one of the spec's options, or any
 * other $ name ($format, $apply), which only Graph would read. Undefined for anything else.
 */
export function missingQueryOption(
  options: ToolParameter[],
  name: string
): ToolParameter | undefined {
  const option = findQueryParameter(options, name);
  if (option || !name.startsWith('$')) return option;
  return { name: name.replace(/^\$+/, ''), wireName: name, type: 'Query', schema: z.any() };
}

/**
 * Defines the query contract shared by registration, discovery, and execution.
 * Undefined means the endpoint does not support this query parameter.
 */
export function queryParameterSchema(
  name: string,
  providerSchema: z.ZodTypeAny,
  config?: QueryParamConfig
): z.ZodTypeAny | undefined {
  const bareName = name.replace(/^\$/, '').toLowerCase();
  if (!isQueryParamSupported(config, bareName)) return undefined;

  const source =
    providerSchema instanceof z.ZodOptional
      ? (providerSchema.unwrap() as z.ZodTypeAny)
      : providerSchema;
  let schema = source;
  switch (bareName) {
    case 'select':
    case 'expand':
    case 'orderby':
      // Both forms serialize to Graph's comma-separated field list. Previously
      // discovery advertised an array while normal registration required a string.
      schema = z.union([z.string(), z.array(z.string())]);
      break;
    case 'filter':
    case 'search':
      schema = z.string();
      break;
    case 'skiptoken':
      // Synthetic cursors have no generated parameter definition at execution.
      schema = z.string();
      break;
    case 'top':
      // Intersect so a stricter bound from the provider is never relaxed.
      if (config?.maxTop !== undefined) schema = source.and(z.number().max(config.maxTop));
      break;
  }
  // A delta token holds the dates of its sync, so a delta tool cannot require them again
  if (providerSchema.isOptional() || config?.deltaToken) schema = schema.optional();
  const description = getODataParamDescription(bareName, config);
  return description ? schema.describe(description) : schema;
}

import { z } from 'zod';
import {
  getODataParamDescription,
  isQueryParamSupported,
  type QueryParamConfig,
} from './param-descriptions.js';

// OData system query options. Graph wants them with a $, which hack.ts strips from the
// generated names because some MCP clients reject $ in parameter names
const ODATA_QUERY_OPTIONS = new Set([
  'filter',
  'select',
  'expand',
  'orderby',
  'skip',
  'skiptoken',
  'top',
  'count',
  'search',
  'format',
]);

const bareOption = (name: string) => name.replace(/^\$/, '').toLowerCase();

/** True for an OData option with at most one leading $, in any case. */
export function isODataQueryOption(name: string): boolean {
  return ODATA_QUERY_OPTIONS.has(bareOption(name));
}

/** The name Graph expects: $ and lowercase for an OData option, anything else unchanged. */
export function graphQueryParamName(name: string): string {
  return isODataQueryOption(name) ? `$${bareOption(name)}` : name;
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
  if (providerSchema.isOptional()) schema = schema.optional();
  const description = getODataParamDescription(bareName, config);
  return description ? schema.describe(description) : schema;
}

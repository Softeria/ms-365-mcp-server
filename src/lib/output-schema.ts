import { z } from 'zod';
import logger from '../logger.js';
import { withServedInputSchema } from './body-schema-budget.js';

/**
 * The success-response schema of a generated Graph operation, served as the tool's MCP
 * `outputSchema` (spec 2025-06-18) and matched by the `structuredContent` the tool
 * answers. Clients that only call schema-typed tools — code-execution hosts that type a
 * tool result for a script — can use a Graph tool at all only once it declares one.
 *
 * Opt-in (`MS365_MCP_STRUCTURED_OUTPUT`), because declaring a schema is not free: the
 * result then carries the body twice (the text block every client reads today, plus the
 * structured copy), and the schemas add 163 KiB to `tools/list` on the default
 * surface and 454 KiB with --org-mode, on top of the 897 KiB / 1.86 MB of input schema
 * already served — next to a connector budget of 1 MiB (see body-schema-budget.ts). Off,
 * no tool declares a schema and no Graph result carries structuredContent.
 *
 * Only read-only tools (GET, or an endpoints.json `readOnly` query), and only where the
 * result is the Graph body itself: a download, a blob or an alternate representation
 * answers an envelope of this server's own making, which the operation's schema does not
 * describe. Under --toon the text block is not JSON, so there is nothing to parse back.
 *
 * What the schema promises is deliberately weaker than the published one. Graph bodies
 * drift from the spec in one direction that matters — a property typed as an object or
 * an array arrives as `null` (`recurrence`, `from.application`), and `$select`, paging
 * and `excludeResponse` all hand back a subset — so every property is optional and
 * nullable, and unknown keys pass: the server rejects a result its own schema refuses
 * (and so does a validating client), and a working read must not start failing over a
 * key the spec got wrong. A leaf keeps the type, enum and format the spec gives it, so a
 * value the spec types wrongly can still fail. Those are the published checks; nulls and
 * missing keys were the ones Graph breaks in practice.
 */

/**
 * Levels of nested objects kept. Graph entities nest without end (driveItem → children →
 * driveItem), so the rebuild has to stop somewhere: at the limit a value keeps its kind
 * (an open object, an array) and loses its shape. An array is not a level of its own —
 * the entity in a collection's `value` is read at the depth the collection sits at.
 *
 * 2 types every property a list result hands back directly (`subject` is a string,
 * `importance` one of four names) and names the complex ones as open objects; a get of
 * one entity, where the entity is the response itself, goes one level further and types
 * `body.content` and `start.dateTime` as well. That is as deep as the bytes allow:
 * measured over the full org read surface (176 tools), 2 serves 454 KiB of schema and 3
 * serves ~1.1 MiB — more than a hosted connector is served in total — for entities that
 * carry 40+ properties each. The trimmed spec is already flattened at 3 levels per schema
 * (simplifyNestedPropertiesRecursively); this limit counts across `$ref` hops too.
 */
export const OUTPUT_SCHEMA_MAX_DEPTH = 2;

/** Minimal subset of EndpointConfig needed to decide whether a result is the Graph body. */
export interface OutputSchemaCheckConfig {
  readOnly?: boolean;
  returnDownloadUrl?: boolean;
  blobOutput?: boolean;
  acceptType?: string;
}

/** Minimal subset of a generated endpoint needed to build its output schema. */
export interface OutputSchemaEndpoint {
  alias: string;
  method: string;
  path: string;
  response: z.ZodTypeAny;
}

/** Whether read-only tools declare an outputSchema (MS365_MCP_STRUCTURED_OUTPUT=1|true). */
export function isStructuredOutputEnabled(): boolean {
  return /^(1|true)$/i.test(process.env.MS365_MCP_STRUCTURED_OUTPUT ?? '');
}

/** Keep a rebuilt node's `.describe()` text, which rebuilding would otherwise drop. */
function withDescription(rebuilt: z.ZodTypeAny, original: z.ZodTypeAny, keep = true): z.ZodTypeAny {
  return keep && original.description ? rebuilt.describe(original.description) : rebuilt;
}

/**
 * Drop a scalar's description while keeping its type. zod has no "undescribe", so rebuild
 * from the type - the Graph leaf kinds are covered and anything else keeps its text
 * rather than losing what it is. Same approach as body-schema-budget's pruning.
 */
function withoutDescription(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (!schema.description) return schema;
  if (schema instanceof z.ZodString) return z.string();
  if (schema instanceof z.ZodNumber) return z.number();
  if (schema instanceof z.ZodBoolean) return z.boolean();
  if (schema instanceof z.ZodEnum) return z.enum(schema.options as [string, ...string[]]);
  return schema;
}

/**
 * openapi-zod-client writes an `allOf` of two objects as `left.and(right)` — how the
 * delta and search collections are published. Merge it so the response stays one object
 * schema, which is what an MCP output schema has to be.
 */
function flattenIntersections(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (!(schema instanceof z.ZodIntersection)) return schema;
  const left = flattenIntersections(schema.def.left as z.ZodTypeAny);
  const right = flattenIntersections(schema.def.right as z.ZodTypeAny);
  if (!(left instanceof z.ZodObject) || !(right instanceof z.ZodObject)) return schema;
  return z.object({
    ...(left.shape as Record<string, z.ZodTypeAny>),
    ...(right.shape as Record<string, z.ZodTypeAny>),
  });
}

/**
 * Rebuild `schema` as an output schema: at most OUTPUT_SCHEMA_MAX_DEPTH levels of nested
 * objects, and every property and element optional and nullable with unknown keys
 * allowed (see the module comment — what Graph sends is not always what the spec says,
 * and a schema that refuses the body costs the caller the whole result).
 *
 * `lib/body-schema-budget.ts` prunes depth too, but by the input side's rule: an array
 * level counts, and a value at the limit loses even its type. Read the other way round a
 * list result would describe its entities one level shallower than a get of the same
 * entity, and the cheapest useful thing in the schema — `subject` is a string — would be
 * the first thing dropped.
 */
function rebuildForOutput(schema: z.ZodTypeAny, depth: number): z.ZodTypeAny {
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    // A recursive entity only terminates on the depth limit, so resolve the getter here
    schema instanceof z.ZodLazy
  ) {
    // The caller re-wraps, so peeling here keeps one `.nullish()` per level.
    return rebuildForOutput(schema.unwrap() as z.ZodTypeAny, depth);
  }
  if (schema instanceof z.ZodObject) {
    if (depth >= OUTPUT_SCHEMA_MAX_DEPTH) return z.object({}).loose();
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [key, value] of Object.entries(schema.shape as Record<string, z.ZodTypeAny>)) {
      shape[key] = rebuildForOutput(value, depth + 1).nullish();
    }
    return z.object(shape).loose();
  }
  // A collection, a record and a union are containers, not a level of their own: the
  // entity inside `value` is what the caller reads, at the same depth as a get returns it.
  if (schema instanceof z.ZodArray) {
    return z.array(rebuildForOutput(schema.element as z.ZodTypeAny, depth).nullish());
  }
  if (schema instanceof z.ZodRecord) {
    return z.record(
      schema.keyType,
      rebuildForOutput(schema.valueType as z.ZodTypeAny, depth).nullish()
    );
  }
  if (schema instanceof z.ZodUnion) {
    return z.union(
      (schema.options as z.ZodTypeAny[]).map((option) => rebuildForOutput(option, depth)) as [
        z.ZodTypeAny,
        z.ZodTypeAny,
        ...z.ZodTypeAny[],
      ]
    );
  }
  return withoutDescription(schema);
}

/**
 * Built schemas by response schema, which the generated client shares across the
 * endpoints that answer the same entity. HTTP mode re-registers every tool on every
 * request, and rebuilding plus converting the big Graph entities is the expensive part.
 */
const built = new WeakMap<z.ZodTypeAny, z.ZodObject<z.ZodRawShape> | null>();

function buildOutputSchema(
  response: z.ZodTypeAny,
  toolName: string
): z.ZodObject<z.ZodRawShape> | null {
  const cached = built.get(response);
  if (cached !== undefined) return cached;
  const rebuilt = rebuildForOutput(flattenIntersections(response), 0);
  // A response the operation declares as void, a scalar or a bare array (a download, an
  // action with no body) cannot be an output schema: MCP requires an object root.
  const schema =
    rebuilt instanceof z.ZodObject
      ? withServedInputSchema(rebuilt as z.ZodObject<z.ZodRawShape>, toolName)
      : null;
  built.set(response, schema);
  return schema;
}

/**
 * The tool's `outputSchema`, or undefined when it declares none. Both registration and
 * execution ask this, so the tool that declares a schema is exactly the tool that
 * answers `structuredContent`.
 */
export function graphToolOutputSchema(
  tool: OutputSchemaEndpoint,
  config: OutputSchemaCheckConfig | undefined,
  /** The client that serializes the result; under --toon its text block is not JSON. */
  client: { outputsJson?: boolean } | undefined
): z.ZodObject<z.ZodRawShape> | undefined {
  if (!isStructuredOutputEnabled() || client?.outputsJson === false) return undefined;
  if (tool.method.toUpperCase() !== 'GET' && !config?.readOnly) return undefined;
  // Not the Graph body: a file's bytes, a blob resource, a download URL in place of the
  // content, or whatever representation the caller asks for with Accept.
  if (config?.returnDownloadUrl || config?.blobOutput || config?.acceptType) return undefined;
  if (/\/(content|\$value)$/.test(tool.path)) return undefined;
  return buildOutputSchema(tool.response, tool.alias) ?? undefined;
}

/**
 * The `structuredContent` for a result whose tool declares an output schema: the body the
 * text block carries, parsed back. An empty object when it is not a JSON object after
 * all — the text block still has whatever it was, and no answer at all would cost the
 * caller the result (the SDK refuses it).
 */
export function structuredContentFromText(
  text: string | undefined,
  toolName: string
): Record<string, unknown> {
  try {
    const parsed = text === undefined ? undefined : JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON; warn with the rest.
  }
  logger.warn(`${toolName}: result is not a JSON object, so structuredContent is empty`);
  return {};
}

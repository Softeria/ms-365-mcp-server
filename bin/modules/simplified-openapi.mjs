import fs from 'fs';
import yaml from 'js-yaml';

export function createAndSaveSimplifiedOpenAPI(
  endpointsFile,
  openapiFile,
  openapiTrimmedFile,
  apiVersion = 'v1.0'
) {
  const allEndpoints = JSON.parse(fs.readFileSync(endpointsFile, 'utf8'));
  // Each spec is trimmed against only the endpoints targeting its version. Entries
  // without an explicit apiVersion default to v1.0, so existing endpoints are unchanged.
  // An entry with fixedBody shares another tool's operation (see EndpointConfig in
  // src/graph-tools.ts), so it adds nothing to the spec.
  const endpoints = allEndpoints.filter(
    (endpoint) =>
      !endpoint.disabled && !endpoint.fixedBody && (endpoint.apiVersion ?? 'v1.0') === apiVersion
  );

  const spec = fs.readFileSync(openapiFile, 'utf8');
  const openApiSpec = yaml.load(spec);

  // Synthesize paths that the Graph REST API supports but are missing from
  // Microsoft's published OpenAPI metadata (e.g. range(address='{address}')/format
  // — documented in Excel API but not in the OpenAPI spec).
  for (const endpoint of endpoints) {
    if (!openApiSpec.paths[endpoint.pathPattern]) {
      openApiSpec.paths[endpoint.pathPattern] = {};
    }
  }

  // Strip Microsoft's raw @odata.type metadata from published paths before applying
  // endpoints.json requestBodySchema overrides so opt-in overrides can explicitly expose
  // @odata.type when an endpoint uses an abstract base schema (e.g. attachments).
  if (openApiSpec.paths) {
    removeODataTypeRecursively(openApiSpec.paths);
  }

  // Two cases handled here:
  //  1. The method is missing entirely (Microsoft never published this operation):
  //     synthesize the whole operation from endpoints.json.
  //  2. The method exists but the endpoint declares its own requestBodySchema
  //     (Microsoft published a deprecated/malformed/private-preview body our generator
  //     can't consume, or a body far bigger than what the operation accepts, #757):
  //     override ONLY the request body and keep Microsoft's published
  //     responses/parameters intact, so we don't silently drop upstream fields or mask
  //     a future upstream fix. requestBodySchema is explicit opt-in per endpoint.
  for (const endpoint of endpoints) {
    const pathSpec = openApiSpec.paths[endpoint.pathPattern];
    const methodLower = endpoint.method.toLowerCase();
    if (!pathSpec) continue;

    const operationMissing = !pathSpec[methodLower];
    const overrideBodyOnly =
      !operationMissing &&
      endpoint.requestBodySchema &&
      methodLower !== 'get' &&
      methodLower !== 'delete';

    if (operationMissing) {
      const pathParamMatches = [...endpoint.pathPattern.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      const synthesizedParameters = pathParamMatches.map((paramName) => ({
        name: paramName,
        in: 'path',
        required: true,
        description: `Path parameter: ${paramName}`,
        schema: { type: 'string' },
      }));
      // The fallback used to be the llmTip, then the tool name itself, which reached the
      // model as the whole description ("update-sharepoint-site-onenote-page-content
      // (synthesized)"). Prefer a real sentence built from the same name.
      //
      // The synthesized sentence goes ahead of the llmTip on purpose: graph-tools appends
      // the llmTip to the description at registration, so using it here too shipped it
      // twice in the same tool description. The llmTip stays as the fallback for the tool
      // names with no verb to synthesize from (graph-batch).
      const synthesizedDescription =
        synthesizeDescriptionFromToolName(endpoint.toolName) ||
        endpoint.llmTip ||
        `${endpoint.toolName} (synthesized)`;
      pathSpec[methodLower] = {
        tags: ['drives.driveItem'],
        summary: synthesizedDescription,
        description: synthesizedDescription,
        operationId: endpoint.toolName,
        parameters: synthesizedParameters,
        requestBody:
          methodLower === 'get' || methodLower === 'delete'
            ? undefined
            : {
                description: 'Operation payload',
                required: true,
                content: {
                  'application/json': {
                    // When an endpoint declares a typed body schema in endpoints.json
                    // (for APIs Microsoft hasn't published in its OpenAPI metadata),
                    // use it so the generated client gets a validated `body` param.
                    // Otherwise fall back to a permissive object.
                    schema: endpoint.requestBodySchema ?? {
                      type: 'object',
                      additionalProperties: true,
                    },
                  },
                },
              },
        responses: {
          '2XX': {
            description: 'Success',
            content: {
              'application/json': {
                schema: { type: 'object', additionalProperties: true },
              },
            },
          },
          '4XX': { $ref: '#/components/responses/error' },
          '5XX': { $ref: '#/components/responses/error' },
        },
      };
    } else if (overrideBodyOnly) {
      // Surgical override: replace only the request body, leaving Microsoft's
      // published responses and parameters for this operation untouched.
      pathSpec[methodLower].requestBody = {
        description: pathSpec[methodLower].requestBody?.description || 'Operation payload',
        required: true,
        content: {
          'application/json': {
            schema: endpoint.requestBodySchema,
          },
        },
      };
      // These operations are often published as deprecated/private-preview, which
      // openapi-zod-client skips by default. Declaring a requestBodySchema means we
      // deliberately vouch for the endpoint, so clear the deprecation markers to keep
      // it in the generated client.
      delete pathSpec[methodLower].deprecated;
      delete pathSpec[methodLower]['x-ms-deprecation'];
    }
  }

  for (const [key, value] of Object.entries(openApiSpec.paths)) {
    const e = endpoints.filter((ep) => ep.pathPattern === key);
    if (e.length === 0) {
      delete openApiSpec.paths[key];
    } else {
      for (const [method, operation] of Object.entries(value)) {
        const eo = e.find((ep) => ep.method.toLowerCase() === method);
        if (eo) {
          operation.operationId = eo.toolName;
          if (!operation.description && operation.summary) {
            operation.description = operation.summary;
          }
          operation.description = replaceNavPropertyStub(operation.description, eo.toolName);
          if (operation.parameters) {
            operation.parameters = operation.parameters.map((param) => {
              if (param.$ref && param.$ref.startsWith('#/components/parameters/')) {
                const paramName = param.$ref.replace('#/components/parameters/', '');
                const resolvedParam = openApiSpec.components?.parameters?.[paramName];
                if (resolvedParam) {
                  return { ...resolvedParam };
                }
              }
              return param;
            });
          }
          if (eo.extraQueryParams) {
            operation.parameters = applyExtraQueryParams(operation.parameters, eo);
          }
        } else {
          delete value[method];
        }
      }
    }
  }

  // Both specs: Microsoft declares most success responses under the wildcard `2XX`, which
  // openapi-zod-client ignores - every endpoint's `response` then generates as z.void()
  // and no tool can declare an outputSchema from it.
  normalizeWildcardSuccessResponses(openApiSpec.paths);

  if (openApiSpec.components && openApiSpec.components.schemas) {
    removeODataTypeRecursively(openApiSpec.components.schemas);
    flattenComplexSchemasRecursively(openApiSpec.components.schemas);
  }

  if (openApiSpec.paths) {
    simplifyAnyOfInPaths(openApiSpec.paths);
  }

  console.log('🧹 Pruning unused schemas...');
  const usedSchemas = findUsedSchemas(openApiSpec);
  pruneUnusedSchemas(openApiSpec, usedSchemas);

  fs.writeFileSync(openapiTrimmedFile, yaml.dump(openApiSpec));
}

// Adds the optional query params an endpoint declares in extraQueryParams (name -> JSON
// Schema), for options Microsoft's spec leaves out. A same-named spec param is replaced, not
// kept beside ours: the spec is downloaded fresh, so the build must survive Microsoft adding it.
export function applyExtraQueryParams(parameters, endpoint, warn = console.warn) {
  const extras = Object.entries(endpoint.extraQueryParams ?? {});
  if (extras.length === 0) return parameters;

  const bare = (name) => String(name).replace(/^\$/, '').toLowerCase();
  const declared = new Set(extras.map(([name]) => bare(name)));
  const kept = (parameters ?? []).filter((param) => {
    if (param.in !== 'query' || !declared.has(bare(param.name))) return true;
    warn(
      `${endpoint.toolName}: the spec now has query param ${param.name}; using extraQueryParams`
    );
    return false;
  });
  const added = extras.map(([name, { description, ...schema }]) => ({
    name,
    in: 'query',
    required: false,
    ...(description === undefined ? {} : { description }),
    schema,
  }));
  return [...kept, ...added];
}

// Microsoft's spec is generated from CSDL, so operations that are plain CRUD over a
// navigation property never get prose. They get scaffolding naming the property and its
// parent instead - "Create new navigation property to messages for users" - which
// describes neither the operation nor the resource it acts on. Actions and functions get
// the same treatment in a different shape ("Invoke action setReaction"). That string is
// what the model sees as the tool description.
//
// Only these prose-free shapes are replaced, and each is anchored at both ends so a stub
// prefix followed by real text is never swallowed. Descriptions carrying real prose are
// left alone, including the ones that describe the property rather than the operation
// ("The messages in a mailbox or folder. Read-only. Nullable."): those are the wrong
// subject but often carry detail worth keeping, and descriptionOverride is the right tool
// when they aren't.
const NAV_PROPERTY_STUB =
  /^(?:Create new navigation property(?: to \S+)?(?: for \S+)?|Update the navigation property \S+ in \S+|Delete navigation property \S+ for \S+|Get \S+ from \S+|Invoke (?:action|function) \S+)\.?$/i;

// Leading tool-name tokens that read as verbs. The tool name is a better source than the
// HTTP method: sort-excel-range is a PATCH, and "Update" would lose the point of it.
// Listed explicitly rather than inferred: an unknown leading token means we leave
// Microsoft's text alone, which is the safe direction. `copilot` and `graph` are the only
// tool-name leads that aren't verbs, and both fall out of this map on purpose.
const TOOL_NAME_VERBS = {
  accept: 'Accept',
  add: 'Add',
  cancel: 'Cancel',
  clear: 'Clear',
  copy: 'Copy',
  create: 'Create',
  decline: 'Decline',
  delete: 'Delete',
  dismiss: 'Dismiss',
  extract: 'Extract',
  find: 'Find',
  format: 'Format',
  forward: 'Forward',
  get: 'Get',
  insert: 'Insert',
  list: 'List',
  merge: 'Merge',
  move: 'Move',
  pin: 'Pin',
  reauthorize: 'Reauthorize',
  remove: 'Remove',
  rename: 'Rename',
  reply: 'Reply to',
  search: 'Search',
  send: 'Send',
  set: 'Set',
  share: 'Share',
  snooze: 'Snooze',
  sort: 'Sort',
  unmerge: 'Unmerge',
  unpin: 'Unpin',
  unset: 'Unset',
  update: 'Update',
  upload: 'Upload',
};

// Multi-word verbs, matched before the single-token map. Chaining tokens generically
// would read "Tentatively or accept" for tentatively-accept-event.
//
// reply-all has to live here rather than fall through: "all" reads as a possessive lead
// (see POSSESSIVE_LEADS), so reply-all-mail-message would render "Reply to all mail
// message" - which says reply to every message in the mailbox, the opposite of what the
// tool does.
const COMPOUND_VERBS = {
  'move-rename': 'Move or rename',
  'reply-all': 'Reply to all recipients of',
  'tentatively-accept': 'Tentatively accept',
};

const PRODUCT_NAMES = {
  excel: 'Excel',
  onedrive: 'OneDrive',
  onenote: 'OneNote',
  outlook: 'Outlook',
  planner: 'Planner',
  sharepoint: 'SharePoint',
};

// "my calendar permission" already says whose it is.
const POSSESSIVE_LEADS = new Set(['my', 'your', 'all']);

// Deliberately conservative: a false "singular" only costs an article that reads slightly
// off, while a false "plural" drops an article the sentence needed. Words like status,
// series and news end in s without being plural.
function isPlural(word) {
  return /s$/i.test(word) && !/(ss|us|is|ews)$/i.test(word);
}

// Mass nouns take no article: "Send a mail" and "Upload a file content" both read wrong.
// Only the tail is checked, since that is the noun the article has to agree with - a
// leading "content" would be a modifier ("content type"), which is countable again.
const UNCOUNTABLE_TAILS = new Set(['content', 'mail', 'mime', 'delta']);

// Sound, not spelling. OneDrive/OneNote open with a consonant sound, and so does the
// "yoo" class of u-words (user, unit, unique) - but not upload or update, which really do
// take "an". Listing the yoo- prefixes is narrower and safer than a blanket /^u/.
const CONSONANT_SOUNDING_VOWEL = /^(?:one|use|user|uni|uti|ubi|eu)/i;

function articleFor(word) {
  if (CONSONANT_SOUNDING_VOWEL.test(word)) return 'a ';
  return /^[aeiou]/i.test(word) ? 'an ' : 'a ';
}

export function synthesizeDescriptionFromToolName(toolName) {
  const parts = toolName.split('-');

  let verb = null;
  const compound = Object.keys(COMPOUND_VERBS).find((prefix) => toolName.startsWith(`${prefix}-`));
  if (compound) {
    verb = COMPOUND_VERBS[compound];
    parts.splice(0, compound.split('-').length);
  } else if (parts.length > 1 && TOOL_NAME_VERBS[parts[0]]) {
    verb = TOOL_NAME_VERBS[parts.shift()];
  }
  if (!verb) return null;

  // reply-to-channel-message: the verb phrase already ends in that preposition.
  if (parts[0] === 'to' && verb.endsWith(' to')) parts.shift();
  if (parts.length === 0) return null;

  const words = parts.map((word) => PRODUCT_NAMES[word] ?? word);
  // The article is chosen for the head word, so a plural head has to suppress it too -
  // "a presences by user id" otherwise. The tail matters as well, since that is the noun
  // the phrase is actually about ("Excel table rows").
  const skipArticle =
    verb === 'List' ||
    POSSESSIVE_LEADS.has(parts[0]) ||
    isPlural(parts[0]) ||
    isPlural(parts[parts.length - 1]) ||
    UNCOUNTABLE_TAILS.has(parts[parts.length - 1]);

  return `${verb} ${skipArticle ? '' : articleFor(words[0])}${words.join(' ')}.`;
}

export function replaceNavPropertyStub(description, toolName) {
  if (!description || !NAV_PROPERTY_STUB.test(description.trim())) return description;
  return synthesizeDescriptionFromToolName(toolName) ?? description;
}

function normalizeWildcardSuccessResponses(paths) {
  Object.values(paths || {}).forEach((pathItem) => {
    if (!pathItem || typeof pathItem !== 'object') return;

    Object.entries(pathItem).forEach(([method, operation]) => {
      if (!operation || typeof operation !== 'object') return;
      if (!operation.responses || !operation.responses['2XX']) return;

      const hasConcreteSuccess = Object.keys(operation.responses).some((statusCode) =>
        /^2\d\d$/.test(statusCode)
      );
      if (hasConcreteSuccess) {
        delete operation.responses['2XX'];
        return;
      }

      const successStatus = method === 'post' ? '201' : method === 'delete' ? '204' : '200';
      operation.responses[successStatus] = operation.responses['2XX'];
      delete operation.responses['2XX'];
    });
  });
}

function removeODataTypeRecursively(obj) {
  if (!obj || typeof obj !== 'object') return;

  if (Array.isArray(obj)) {
    obj.forEach((item) => removeODataTypeRecursively(item));
    return;
  }

  Object.keys(obj).forEach((key) => {
    if (key === '@odata.type') {
      delete obj[key];
    } else {
      removeODataTypeRecursively(obj[key]);
    }
  });
}

function simplifyAnyOfInPaths(paths) {
  Object.entries(paths).forEach(([pathKey, pathItem]) => {
    if (!pathItem || typeof pathItem !== 'object') return;

    Object.entries(pathItem).forEach(([method, operation]) => {
      if (!operation || typeof operation !== 'object') return;

      if (operation.parameters && Array.isArray(operation.parameters)) {
        operation.parameters.forEach((param) => {
          if (param.schema && param.schema.anyOf) {
            simplifyAnyOfSchema(param.schema, `Path ${pathKey} ${method} parameter`);
          }
        });
      }

      if (operation.requestBody && operation.requestBody.content) {
        Object.entries(operation.requestBody.content).forEach(([mediaType, mediaTypeObj]) => {
          if (mediaTypeObj.schema && mediaTypeObj.schema.anyOf) {
            simplifyAnyOfSchema(
              mediaTypeObj.schema,
              `Path ${pathKey} ${method} requestBody ${mediaType}`
            );
          }
        });
      }

      if (operation.responses) {
        Object.entries(operation.responses).forEach(([statusCode, response]) => {
          if (response.content) {
            Object.entries(response.content).forEach(([mediaType, mediaTypeObj]) => {
              if (mediaTypeObj.schema && mediaTypeObj.schema.anyOf) {
                simplifyAnyOfSchema(
                  mediaTypeObj.schema,
                  `Path ${pathKey} ${method} response ${statusCode} ${mediaType}`
                );
              }
            });
          }
        });
      }
    });
  });
}

function simplifyAnyOfSchema(schema, context) {
  if (!schema.anyOf || !Array.isArray(schema.anyOf)) return;

  const anyOfItems = schema.anyOf;

  if (anyOfItems.length === 2) {
    const hasRef = anyOfItems.some((item) => item.$ref);
    const hasNullableObject = anyOfItems.some(
      (item) => item.type === 'object' && item.nullable === true && Object.keys(item).length <= 2
    );

    if (hasRef && hasNullableObject) {
      console.log(`Simplifying anyOf in ${context} (ref + nullable object pattern)`);
      const refItem = anyOfItems.find((item) => item.$ref);
      delete schema.anyOf;
      schema.$ref = refItem.$ref;
      schema.nullable = true;
    }
  } else if (anyOfItems.length > 2) {
    console.log(`Simplifying anyOf in ${context} (multiple options)`);
    schema.type = anyOfItems[0].type || 'object';
    schema.nullable = true;
    schema.description = `${schema.description || ''} [Simplified from ${
      anyOfItems.length
    } options]`.trim();
    delete schema.anyOf;
  }
}

function flattenComplexSchemasRecursively(schemas) {
  Object.entries(schemas).forEach(([schemaName, schema]) => {
    if (!schema || typeof schema !== 'object') return;

    flattenComplexSchema(schema, schemaName);

    if (schema.allOf) {
      const flattenedSchema = mergeAllOfSchemas(schema.allOf, schemas);
      Object.assign(schema, flattenedSchema);
      delete schema.allOf;
    }

    if (schema.properties && shouldReduceProperties(schema)) {
      reduceProperties(schema, schemaName);
    }

    if (schema.properties) {
      simplifyNestedPropertiesRecursively(schema.properties);
    }
  });
}

function flattenComplexSchema(schema, schemaName) {
  if (schema.anyOf && Array.isArray(schema.anyOf)) {
    if (schema.anyOf.length === 2) {
      const hasRef = schema.anyOf.some((item) => item.$ref);
      const hasNullableObject = schema.anyOf.some(
        (item) => item.type === 'object' && item.nullable === true && Object.keys(item).length <= 2
      );

      if (hasRef && hasNullableObject) {
        console.log(`Simplifying anyOf in ${schemaName} (ref + nullable object pattern)`);
        const refItem = schema.anyOf.find((item) => item.$ref);
        delete schema.anyOf;
        schema.$ref = refItem.$ref;
        schema.nullable = true;
      }
    } else if (schema.anyOf.length > 2) {
      console.log(`Simplifying anyOf in ${schemaName} (${schema.anyOf.length} options)`);
      const firstOption = schema.anyOf[0];
      schema.type = firstOption.type || 'object';
      schema.nullable = true;
      schema.description = `${schema.description || ''} [Simplified from ${
        schema.anyOf.length
      } options]`.trim();
      delete schema.anyOf;
    }
  }

  if (schema.oneOf && Array.isArray(schema.oneOf) && schema.oneOf.length > 2) {
    console.log(`Simplifying oneOf in ${schemaName} (${schema.oneOf.length} options)`);
    const firstOption = schema.oneOf[0];
    schema.type = firstOption.type || 'object';
    schema.nullable = true;
    schema.description = `${schema.description || ''} [Simplified from ${
      schema.oneOf.length
    } options]`.trim();
    delete schema.oneOf;
  }
}

function shouldReduceProperties(schema) {
  if (!schema.properties) return false;
  const propertyCount = Object.keys(schema.properties).length;
  return propertyCount > 25;
}

function reduceProperties(schema, schemaName) {
  const properties = schema.properties;
  const propertyCount = Object.keys(properties).length;

  if (propertyCount > 25) {
    console.log(`Reducing properties in ${schemaName} (${propertyCount} -> 25)`);

    const priorityProperties = [
      'id',
      'name',
      'displayName',
      'description',
      'createdDateTime',
      'lastModifiedDateTime',
      'status',
      'state',
      'type',
      'value',
      'email',
      'userPrincipalName',
      'title',
      'content',
      'body',
      'subject',
      'message',
      'attachments',
      'error',
      'code',
      'details',
      'url',
      'href',
      'path',
      'method',
      'enabled',
      'singleValueExtendedProperties',
      'multiValueExtendedProperties',
      'start',
      'end',
      'location',
      'showAs',
      'sensitivity',
      'isAllDay',
      'importance',
      'isOnlineMeeting',
      'isReminderOn',
      'attendees',
      'recurrence',
      'reminderMinutesBeforeStart',
      'allowNewTimeProposals',
      'responseRequested',
      'from',
      'toRecipients',
    ];

    const keptProperties = {};
    const propertyKeys = Object.keys(properties);

    priorityProperties.forEach((key) => {
      if (properties[key]) {
        keptProperties[key] = properties[key];
      }
    });

    const remainingSlots = Math.max(0, 25 - Object.keys(keptProperties).length);
    const otherKeys = propertyKeys.filter((key) => !keptProperties[key]);

    if (remainingSlots > 0) {
      otherKeys.slice(0, remainingSlots).forEach((key) => {
        keptProperties[key] = properties[key];
      });
    }

    schema.properties = keptProperties;
    schema.additionalProperties = true;
    schema.description = `${
      schema.description || ''
    } [Note: Simplified from ${propertyCount} properties to 25 most common ones]`.trim();
  }
}

function mergeAllOfSchemas(allOfArray, allSchemas, visited = new Set()) {
  const merged = {
    type: 'object',
    properties: {},
  };

  allOfArray.forEach((item) => {
    if (item.$ref) {
      const refSchemaName = item.$ref.replace('#/components/schemas/', '');

      if (visited.has(refSchemaName)) {
        return;
      }
      visited.add(refSchemaName);

      const refSchema = allSchemas[refSchemaName];
      if (refSchema) {
        console.log(
          `Processing ref ${refSchemaName} for ${item.title}, exists: true, has properties: ${!!refSchema.properties}, has allOf: ${!!refSchema.allOf}`
        );

        if (refSchema.allOf) {
          const nestedMerged = mergeAllOfSchemas(refSchema.allOf, allSchemas, new Set(visited));
          Object.assign(merged.properties, nestedMerged.properties);
          if (nestedMerged.required) {
            merged.required = [...(merged.required || []), ...nestedMerged.required];
          }
          if (nestedMerged.description && !merged.description) {
            merged.description = nestedMerged.description;
          }
        }

        if (refSchema.properties) {
          console.log(`Ensuring ${item.title} has all required properties from ${refSchemaName}`);
          Object.assign(merged.properties, refSchema.properties);
        }
        if (refSchema.required) {
          merged.required = [...(merged.required || []), ...refSchema.required];
        }
        if (refSchema.description && !merged.description) {
          merged.description = refSchema.description;
        }
      }
    } else if (item.properties) {
      Object.assign(merged.properties, item.properties);
      if (item.required) {
        merged.required = [...(merged.required || []), ...item.required];
      }
    }
  });

  if (merged.required) {
    merged.required = [...new Set(merged.required)];
  }

  return merged;
}

function simplifyNestedPropertiesRecursively(properties, currentDepth = 0, maxDepth = 3) {
  if (!properties || typeof properties !== 'object' || currentDepth >= maxDepth) {
    return;
  }

  Object.keys(properties).forEach((key) => {
    const prop = properties[key];

    if (prop && typeof prop === 'object') {
      if (currentDepth === maxDepth - 1 && prop.properties) {
        console.log(`Flattening nested property at depth ${currentDepth}: ${key}`);
        prop.type = 'object';
        prop.description = `${prop.description || ''} [Simplified: nested object]`.trim();
        delete prop.properties;
        delete prop.additionalProperties;
      } else if (prop.properties) {
        simplifyNestedPropertiesRecursively(prop.properties, currentDepth + 1, maxDepth);
      }

      if (prop.anyOf && Array.isArray(prop.anyOf)) {
        if (prop.anyOf.length === 2) {
          const hasRef = prop.anyOf.some((item) => item.$ref);
          const hasNullableObject = prop.anyOf.some(
            (item) =>
              item.type === 'object' && item.nullable === true && Object.keys(item).length <= 2
          );

          if (hasRef && hasNullableObject) {
            console.log(`Simplifying anyOf in property ${key} (ref + nullable object pattern)`);
            const refItem = prop.anyOf.find((item) => item.$ref);
            delete prop.anyOf;
            prop.$ref = refItem.$ref;
            prop.nullable = true;
          }
        } else if (prop.anyOf.length > 2) {
          prop.type = prop.anyOf[0].type || 'object';
          prop.nullable = true;
          prop.description =
            `${prop.description || ''} [Simplified from ${prop.anyOf.length} options]`.trim();
          delete prop.anyOf;
        }
      }

      if (prop.oneOf && Array.isArray(prop.oneOf) && prop.oneOf.length > 2) {
        prop.type = prop.oneOf[0].type || 'object';
        prop.nullable = true;
        prop.description =
          `${prop.description || ''} [Simplified from ${prop.oneOf.length} options]`.trim();
        delete prop.oneOf;
      }
    }
  });
}

function findUsedSchemas(openApiSpec) {
  const usedSchemas = new Set();
  const schemasToProcess = [];
  const schemas = openApiSpec.components?.schemas || {};
  const responses = openApiSpec.components?.responses || {};
  const requestBodies = openApiSpec.components?.requestBodies || {};
  const paths = openApiSpec.paths || {};

  Object.entries(paths).forEach(([, pathItem]) => {
    Object.entries(pathItem).forEach(([, operation]) => {
      if (typeof operation !== 'object') return;

      if (operation.requestBody?.$ref) {
        const requestBodyName = operation.requestBody.$ref.replace(
          '#/components/requestBodies/',
          ''
        );
        const requestBodyDefinition = requestBodies[requestBodyName];
        if (requestBodyDefinition?.content) {
          Object.values(requestBodyDefinition.content).forEach((content) => {
            if (content.schema?.$ref) {
              const schemaName = content.schema.$ref.replace('#/components/schemas/', '');
              schemasToProcess.push(schemaName);
            }
            if (content.schema?.properties) {
              findRefsInObject(content.schema.properties, (ref) => {
                const schemaName = ref.replace('#/components/schemas/', '');
                schemasToProcess.push(schemaName);
              });
            }
          });
        }
      }

      if (operation.requestBody?.content) {
        Object.values(operation.requestBody.content).forEach((content) => {
          if (content.schema?.$ref) {
            const schemaName = content.schema.$ref.replace('#/components/schemas/', '');
            schemasToProcess.push(schemaName);
          }
          if (content.schema?.properties?.requests?.items?.$ref) {
            const schemaName = content.schema.properties.requests.items.$ref.replace(
              '#/components/schemas/',
              ''
            );
            schemasToProcess.push(schemaName);
          }
          // Trace refs nested anywhere in an inline request body (e.g. a property's
          // anyOf: [{$ref}, {nullable object}]). Without this they're pruned as unused,
          // then stripped as a "broken reference", degrading the body to a bare object.
          if (content.schema) {
            findRefsInObject(content.schema, (ref) =>
              schemasToProcess.push(ref.replace('#/components/schemas/', ''))
            );
          }
        });
      }

      if (operation.responses) {
        Object.entries(operation.responses).forEach(([, response]) => {
          if (response.$ref) {
            const responseName = response.$ref.replace('#/components/responses/', '');
            const responseDefinition = responses[responseName];
            if (responseDefinition?.content) {
              Object.values(responseDefinition.content).forEach((content) => {
                if (content.schema?.$ref) {
                  const schemaName = content.schema.$ref.replace('#/components/schemas/', '');
                  schemasToProcess.push(schemaName);
                }
              });
            }
          }

          if (response.content) {
            Object.values(response.content).forEach((content) => {
              if (content.schema?.$ref) {
                const schemaName = content.schema.$ref.replace('#/components/schemas/', '');
                schemasToProcess.push(schemaName);
              }
              if (content.schema?.allOf) {
                content.schema.allOf.forEach((allOfItem) => {
                  if (allOfItem.$ref) {
                    const schemaName = allOfItem.$ref.replace('#/components/schemas/', '');
                    schemasToProcess.push(schemaName);
                  }
                  if (allOfItem.properties?.value?.items?.$ref) {
                    const schemaName = allOfItem.properties.value.items.$ref.replace(
                      '#/components/schemas/',
                      ''
                    );
                    schemasToProcess.push(schemaName);
                  }
                });
              }
              // Trace refs nested anywhere in an inline response schema.
              if (content.schema) {
                findRefsInObject(content.schema, (ref) =>
                  schemasToProcess.push(ref.replace('#/components/schemas/', ''))
                );
              }
            });
          }
        });
      }

      if (operation.parameters) {
        operation.parameters.forEach((param) => {
          if (param.schema?.$ref) {
            const schemaName = param.schema.$ref.replace('#/components/schemas/', '');
            schemasToProcess.push(schemaName);
          }
        });
      }
    });
  });

  const visited = new Set();

  function processSchema(schemaName) {
    if (visited.has(schemaName)) return;
    visited.add(schemaName);

    const schema = schemas[schemaName];
    if (!schema) {
      console.log(`⚠️  Warning: Schema ${schemaName} not found`);
      return;
    }

    usedSchemas.add(schemaName);

    findRefsInObject(schema, (ref) => {
      const refSchemaName = ref.replace('#/components/schemas/', '');
      if (schemas[refSchemaName]) {
        processSchema(refSchemaName);
      } else {
        console.log(`⚠️  Schema ${schemaName} references missing schema: ${refSchemaName}`);
      }
    });
  }

  schemasToProcess.forEach((schemaName) => processSchema(schemaName));

  [
    'microsoft.graph.ODataErrors.ODataError',
    'microsoft.graph.ODataErrors.MainError',
    'microsoft.graph.ODataErrors.ErrorDetails',
    'microsoft.graph.ODataErrors.InnerError',
  ].forEach((errorSchema) => {
    if (schemas[errorSchema]) {
      processSchema(errorSchema);
    }
  });

  console.log(
    `   Found ${usedSchemas.size} used schemas out of ${Object.keys(schemas).length} total schemas`
  );

  return usedSchemas;
}

function findRefsInObject(obj, callback, visited = new Set()) {
  if (!obj || typeof obj !== 'object' || visited.has(obj)) return;
  visited.add(obj);

  if (Array.isArray(obj)) {
    obj.forEach((item) => findRefsInObject(item, callback, visited));
    return;
  }

  Object.entries(obj).forEach(([key, value]) => {
    if (key === '$ref' && typeof value === 'string' && value.startsWith('#/components/schemas/')) {
      callback(value);
    } else if (typeof value === 'object') {
      findRefsInObject(value, callback, visited);
    }
  });
}

function cleanBrokenRefs(obj, availableSchemas, visited = new Set()) {
  if (!obj || typeof obj !== 'object' || visited.has(obj)) return;
  visited.add(obj);

  if (Array.isArray(obj)) {
    for (let i = obj.length - 1; i >= 0; i--) {
      const item = obj[i];
      if (item && typeof item === 'object' && item.$ref) {
        const refSchemaName = item.$ref.replace('#/components/schemas/', '');
        if (!availableSchemas[refSchemaName]) {
          console.log(`   Removing broken reference: ${refSchemaName}`);
          obj.splice(i, 1);
        }
      } else if (typeof item === 'object') {
        cleanBrokenRefs(item, availableSchemas, visited);
      }
    }
    return;
  }

  Object.entries(obj).forEach(([key, value]) => {
    if (key === '$ref' && typeof value === 'string' && value.startsWith('#/components/schemas/')) {
      const refSchemaName = value.replace('#/components/schemas/', '');
      if (!availableSchemas[refSchemaName]) {
        console.log(`   Removing broken $ref: ${refSchemaName}`);
        delete obj[key];
        if (Object.keys(obj).length === 0) {
          obj.type = 'object';
        }
      }
    } else if (typeof value === 'object') {
      cleanBrokenRefs(value, availableSchemas, visited);
    }
  });
}

function pruneUnusedSchemas(openApiSpec, usedSchemas) {
  const schemas = openApiSpec.components?.schemas || {};
  const originalCount = Object.keys(schemas).length;

  Object.keys(schemas).forEach((schemaName) => {
    if (!usedSchemas.has(schemaName)) {
      delete schemas[schemaName];
    }
  });

  Object.values(schemas).forEach((schema) => {
    if (schema) {
      cleanBrokenRefs(schema, schemas);
    }
  });

  if (openApiSpec.components?.responses) {
    Object.values(openApiSpec.components.responses).forEach((response) => {
      if (response) {
        cleanBrokenRefs(response, schemas);
      }
    });
  }

  if (openApiSpec.paths) {
    Object.values(openApiSpec.paths).forEach((pathItem) => {
      if (pathItem) {
        cleanBrokenRefs(pathItem, schemas);
      }
    });
  }

  const newCount = Object.keys(schemas).length;
  const reduction = (((originalCount - newCount) / originalCount) * 100).toFixed(1);

  console.log(`   Removed ${originalCount - newCount} unused schemas (${reduction}% reduction)`);
  console.log(`   Final schema count: ${newCount} (from ${originalCount})`);

  if (openApiSpec.components?.responses) {
    const usedResponses = new Set();

    Object.values(openApiSpec.paths || {}).forEach((pathItem) => {
      Object.values(pathItem).forEach((operation) => {
        if (operation.responses) {
          Object.values(operation.responses).forEach((response) => {
            if (response.$ref) {
              const responseName = response.$ref.replace('#/components/responses/', '');
              usedResponses.add(responseName);
            }
          });
        }
      });
    });

    usedResponses.add('error');

    const responses = openApiSpec.components.responses;
    const originalResponseCount = Object.keys(responses).length;

    Object.keys(responses).forEach((responseName) => {
      if (!usedResponses.has(responseName)) {
        delete responses[responseName];
      }
    });

    const newResponseCount = Object.keys(responses).length;
    console.log(
      `   Removed ${originalResponseCount - newResponseCount} unused responses (from ${originalResponseCount} to ${newResponseCount})`
    );
  }

  if (openApiSpec.components?.requestBodies) {
    const usedRequestBodies = new Set();

    Object.values(openApiSpec.paths || {}).forEach((pathItem) => {
      Object.values(pathItem).forEach((operation) => {
        if (operation.requestBody?.$ref) {
          const requestBodyName = operation.requestBody.$ref.replace(
            '#/components/requestBodies/',
            ''
          );
          usedRequestBodies.add(requestBodyName);
        }
      });
    });

    const requestBodies = openApiSpec.components.requestBodies;
    const originalRequestBodyCount = Object.keys(requestBodies).length;

    Object.keys(requestBodies).forEach((requestBodyName) => {
      if (!usedRequestBodies.has(requestBodyName)) {
        delete requestBodies[requestBodyName];
      }
    });

    const newRequestBodyCount = Object.keys(requestBodies).length;
    console.log(
      `   Removed ${originalRequestBodyCount - newRequestBodyCount} unused request bodies (from ${originalRequestBodyCount} to ${newRequestBodyCount})`
    );
  }
}

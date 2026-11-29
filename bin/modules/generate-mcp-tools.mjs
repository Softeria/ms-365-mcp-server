import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

function runLocalCli(name, args) {
  const dir = path.join(projectRoot, 'node_modules', name);
  const { bin } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const executable = typeof bin === 'string' ? bin : bin[name];
  execFileSync(process.execPath, [path.join(dir, executable), ...args], { stdio: 'inherit' });
}

/**
 * Converts single-quoted `path:` strings that contain function-style OData segments with
 * quoted parameters (e.g. `range(address=':address')`) into template literals, so the
 * nested single quotes no longer break the generated TypeScript. A function may take
 * several parameters, quoted or not, in any order:
 * `getAllTranscripts(userId=':userId',startDateTime=:startDateTime)`.
 */
export function fixFunctionStylePaths(clientCode) {
  return clientCode.replace(/(path:\s*)'(\/[^']*\([^)]*=':[\w]+'[^)]*\)[^']*)'/g, '$1`$2`');
}

/**
 * openapi-zod-client emits zod 3 code. Rewrites the parts zod 4 rejects or treats differently:
 * - `.strict()` and `.passthrough()` become `.loose()`, so unknown Graph properties pass
 *   through (#248).
 * - one-argument `z.record(x)` gets the string key schema zod 4 requires.
 * - `.uuid()` becomes `.guid()`; zod 4's `.uuid()` checks RFC variant bits that Microsoft
 *   ids such as skuId do not always have.
 * - `.default(x)` becomes `.meta({ default: x })`. Every default sits in an optional field,
 *   where zod 3 left a missing value missing and zod 4 fills it in - SaveToSentItems: false
 *   on every send-mail. The JSON Schema still shows the default.
 */
export function toZod4(clientCode) {
  const code = clientCode
    .replace(/\.(strict|passthrough)\(\)/g, '.loose()')
    .replace(/z\.record\((?!z\.string\(\),)/g, 'z.record(z.string(), ')
    .replace(/\.uuid\(\)/g, '.guid()')
    .replace(/\.default\(([^()]*)\)/g, '.meta({ default: $1 })');
  // A default the rewrite missed would quietly be sent to Graph again
  const missed = code.match(/\.default\(.*/);
  if (missed) throw new Error(`toZod4 could not rewrite ${missed[0].slice(0, 80)}`);
  return code;
}

export function generateMcpTools(openapiTrimmedFile, clientFilePath) {
  try {
    console.log(
      `Generating ${path.basename(clientFilePath)} from ${path.basename(openapiTrimmedFile)} using openapi-zod-client...`
    );

    const outputDir = path.dirname(clientFilePath);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
      console.log(`Created directory: ${outputDir}`);
    }

    runLocalCli('openapi-zod-client', [
      openapiTrimmedFile,
      '-o',
      clientFilePath,
      '--with-description',
      '--strict-objects',
      '--additional-props-default-value=false',
    ]);

    console.log(`Generated client code at: ${clientFilePath}`);

    let clientCode = fs.readFileSync(clientFilePath, 'utf-8');
    clientCode = clientCode.replace(/'@zodios\/core';/, "'./hack.js';");

    clientCode = toZod4(clientCode);

    console.log('Stripping unused errors arrays from endpoint definitions...');
    // I didn't make up this crazy regex myself; you know who did. It seems works though.
    clientCode = clientCode.replace(/,?\s*errors:\s*\[[\s\S]*?],?(?=\s*})/g, '');

    console.log('Decoding HTML entities in path patterns...');
    // openapi-zod-client HTML-encodes special characters in path patterns
    // This breaks Microsoft Graph function-style APIs like range(address='A1:G10')
    clientCode = clientCode.replace(/&#x3D;/g, '='); // Decode = sign
    clientCode = clientCode.replace(/&#x27;/g, "'"); // Decode single quote
    clientCode = clientCode.replace(/&#x28;/g, '('); // Decode left paren
    clientCode = clientCode.replace(/&#x29;/g, ')'); // Decode right paren
    clientCode = clientCode.replace(/&#x3A;/g, ':'); // Decode colon

    console.log('Fixing function-style API paths with template literals...');
    // After HTML decoding, paths like range(address=':address') have nested single quotes
    // which cause TypeScript syntax errors. Convert the path string from single quotes
    // to backticks (template literal) so single quotes can remain inside.
    // Match: path: '/...range(param=':value')...',
    // Replace with: path: `/...range(param=':value')...`,
    clientCode = fixFunctionStylePaths(clientCode);

    // openapi-zod-client emits z.instanceof(File) for `format: binary` bodies; MCP
    // transports JSON so no caller produces File. Body marshaller decodes the string.
    clientCode = clientCode.replace(
      /z\.instanceof\(File\)/g,
      "z.string().describe('Base64-encoded file content. The server decodes it and PUTs the raw bytes to Microsoft Graph.')"
    );

    fs.writeFileSync(clientFilePath, clientCode);

    // Format the generated client so `npm run generate` output is prettier-stable and
    // the format:check step in `npm run verify` passes deterministically across versions.
    console.log('Formatting generated client with Prettier...');
    runLocalCli('prettier', ['--write', clientFilePath]);

    return true;
  } catch (error) {
    throw new Error(`Error generating client code: ${error.message}`);
  }
}

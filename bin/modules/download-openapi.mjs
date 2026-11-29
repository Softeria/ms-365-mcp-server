import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';

export const GRAPH_METADATA_REVISION = '411a1a7976f32abecef2422005fac0d22e4b6c8a';
const GRAPH_OPENAPI_ROOT = `https://raw.githubusercontent.com/microsoftgraph/msgraph-metadata/${GRAPH_METADATA_REVISION}/openapi`;

// Update this revision and both hashes together to adopt new Microsoft metadata.
export const GRAPH_OPENAPI = {
  'v1.0': {
    url: `${GRAPH_OPENAPI_ROOT}/v1.0/openapi.yaml`,
    sha256: 'bd6385c5eb3df05a69da5f39359d9df61a44d0032d9b2234a97f4c29c0826d4d',
  },
  beta: {
    url: `${GRAPH_OPENAPI_ROOT}/beta/openapi.yaml`,
    sha256: '906f72ba16b7351f0459397828082ebbaa0baa7e08a0c903a0b63f8a30eff67e',
  },
};

function verifySpec(content, sha256, source) {
  if (createHash('sha256').update(content).digest('hex') !== sha256) {
    throw new Error(`SHA-256 mismatch for OpenAPI specification: ${source}`);
  }
}

export async function downloadGraphOpenAPI(targetFile, { url, sha256 }, forceDownload = false) {
  if (fs.existsSync(targetFile) && !forceDownload) {
    verifySpec(fs.readFileSync(targetFile), sha256, `${targetFile} (retry with --force)`);
    return false;
  }

  console.log(`Downloading OpenAPI specification from ${url}`);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download: ${response.status} ${response.statusText}`);
  }

  const content = Buffer.from(await response.arrayBuffer());
  verifySpec(content, sha256, url);
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, content);
  return true;
}

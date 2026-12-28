import './helpers/zotero-stub';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import Ajv from 'ajv/dist/2020';
import { handleMcpRequest, MCP_PATH } from '../src/server/mcp-endpoint';
import { handleSearchRequest, handleSimilarRequest, REST_PATHS } from '../src/server/rest-endpoints';
import { OPEN_PATH, handleOpenRequest } from '../src/server/open-endpoint';

const spec = parse(readFileSync('api/openapi.yaml','utf8'));
const ajv = new Ajv({strict:false});
function matches(schema: object, data: unknown) {
  const valid = ajv.compile({components:spec.components, ...schema});
  assert.ok(valid(data), ajv.errorsText(valid.errors));
}
test('OpenAPI paths and published MCP input schemas match the running adapters', async () => {
  const paths = [...Object.values(REST_PATHS), OPEN_PATH];
  assert.deepEqual(Object.keys(spec.paths).sort(),[...paths,MCP_PATH].sort());
  const [status,,body] = await handleMcpRequest({
    method:'POST', headers:{}, data:spec.paths[MCP_PATH].post.requestBody.content['application/json'].example,
  });
  assert.equal(status,200);
  const response = JSON.parse(body);
  matches(spec.paths[MCP_PATH].post.responses[200].content['application/json'].schema,response);
  const tools = response.result.tools;
  assert.equal(tools.length,Object.keys(REST_PATHS).length);
  for (const path of Object.values(REST_PATHS)) {
    const op = spec.paths[path].get;
    const tool = tools.find((t: {name:string}) => t.name === op['x-mcp'].name);
    assert.ok(tool, path);
    for (const p of op.parameters) {
      const key = p['x-mcp-name'];
      assert.deepEqual(tool.inputSchema.properties[key],p.schema);
      assert.equal(tool.inputSchema.required?.includes(key) ?? false,p.required);
    }
  }
});
test('HTTP error bodies and launcher responses conform to the declared media types', async () => {
  for (const [path,handler] of [[REST_PATHS.search,handleSearchRequest],[REST_PATHS.similar,handleSimilarRequest],[OPEN_PATH,handleOpenRequest]] as const) {
    const [status,type,body] = await handler({headers:{},searchParams:new URLSearchParams()});
    assert.equal(status,400);
    const media = String(type).split(';')[0];
    const content = spec.paths[path].get.responses[status].content[media];
    matches(content.schema,media === 'application/json' ? JSON.parse(body) : body);
  }
  const [status] = await handleOpenRequest({headers:{purpose:'prefetch'},searchParams:new URLSearchParams('target=select&key=TEST1234')});
  assert.equal(status,204);
  assert.ok(spec.paths[OPEN_PATH].get.responses[status]);
});

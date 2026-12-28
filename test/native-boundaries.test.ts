import { installZoteroStub } from './helpers/zotero-stub';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { registerEndpoints, unregisterEndpoints } from '../src/server/server-manager';
import { MCP_PATH } from '../src/server/mcp-endpoint';

test('route collisions are atomic and shutdown leaves foreign routes intact', () => {
  const z = installZoteroStub();
  const foreign = class {};
  const endpoints: Record<string, unknown> = { [MCP_PATH]: foreign };
  z.Server = { Endpoints: endpoints, port: 23119 };
  registerEndpoints();
  assert.deepEqual(Object.entries(endpoints), [[MCP_PATH, foreign]]);
  delete endpoints[MCP_PATH];
  registerEndpoints();
  registerEndpoints();
  assert.equal(Object.keys(endpoints).length, 5);
  endpoints[MCP_PATH] = foreign;
  unregisterEndpoints();
  assert.deepEqual(endpoints, { [MCP_PATH]: foreign });
});

// Parse assignments so comments, strings and comparisons do not trigger the guard.
function violations(file: string, source: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(n: ts.Node) {
    const code = (v: ts.Node) => v.getText(tree).replace(/\s+|asany|[()]/g, '').replace(/\[['"]([\w$]+)['"]\]/g, '.$1');
    const report = () => hits.push(file + ':' + (tree.getLineAndCharacterOfPosition(n.getStart()).line + 1));
    if (ts.isIdentifier(n) && n.text === 'PatchHelper') report();
    if (ts.isCallExpression(n)) {
      const callee = code(n.expression);
      if (/\.(patch|mockImplementation|spyOn|mock\.method)$/.test(callee)) report();
      if (/^(Object|Reflect)\.(definePropert(y|ies)|setPrototypeOf|assign|set)$/.test(callee) &&
        /\.prototype\b|^(Zotero|embeddingPipeline|searchEngine|indexingEngine|textExtractor|console|process)\b/.test(code(n.arguments[0]))) report();
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = code(n.left);
      // The five HTTP constructors declare their own initial endpoint shape.
      const endpoint = /^src\/server\//.test(file) && /^ZotSeek\w+Endpoint\.prototype$/.test(target)
        && ts.isObjectLiteralExpression(n.right);
      if (!endpoint && (/\.prototype\b|^(console|process|embeddingPipeline|searchEngine|indexingEngine|textExtractor)\./.test(target) ||
        /^(Zotero|Z)\./.test(target) && !/^Zotero\.(ZotSeek|zotseekIndexGeneration)(\.value)?$/.test(target) ||
        file.startsWith('src/') && /\./.test(target) && !/^(this\.|.*\.on(message|error)$)/.test(target)
          && (ts.isArrowFunction(n.right) || ts.isFunctionExpression(n.right)))) report();
    }
    ts.forEachChild(n, visit);
  }
  visit(tree);
  return hits;
}

test('runtime code and test suites do not patch host APIs, services or prototypes', () => {
  assert.equal(violations('src/demo.ts', "x.prototype.f = fn; t.mock.method(obj, 'f'); Zotero['debug'] = f; a.embed = () => 1;").length, 4);
  const root = path.resolve(__dirname, '..');
  function walk(dir: string): string[] {
    return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry => {
      const file = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(file) : /\.[jt]s$/.test(file) ? [file] : [];
    });
  }
  const files = ['bootstrap.js', ...['src', 'test', 'content'].flatMap(walk)];
  assert.deepEqual(files.flatMap(file => violations(file, fs.readFileSync(path.join(root, file), 'utf8'))), []);
});

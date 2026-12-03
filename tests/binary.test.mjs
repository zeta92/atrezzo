// Binary passthrough fixtures (`bodyBase64` / `bodyFile`): exact bytes, never JSON-stringified.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMockServer } from '../scripts/lib/serve.mjs';
import { loadScenario } from '../scripts/lib/scenario.mjs';
import { tmpProject, cli } from './helpers.mjs';

// A protobuf message: field 1 varint 150, field 2 string "hi", plus bytes that are not valid UTF-8.
const BYTES = Buffer.from([0x08, 0x96, 0x01, 0x12, 0x02, 0x68, 0x69, 0xff, 0x00, 0xfe]);
const B64 = BYTES.toString('base64');

const SCENARIO = `name: proto
seed: 1
endpoints:
  - path: /api/message
    passthrough: { fixture: message }
  - path: /api/blob
    passthrough: { fixture: blob }
`;

function rawGet(url, method = 'GET') {
  return new Promise((ok, ko) => {
    const req = httpRequest(url, { method, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => ok({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
      res.on('error', ko);
    });
    req.on('error', ko);
    req.end();
  });
}

const project = (extra = {}) => tmpProject({
  'scenarios/proto.yaml': SCENARIO,
  'atrezzo/fixtures/message.json': JSON.stringify({ status: 200, contentType: 'application/x-protobuf', bodyBase64: B64 }),
  'atrezzo/fixtures/blob.json': JSON.stringify({ status: 200, bodyFile: 'blob.bin' }),
  'atrezzo/fixtures/blob.bin': BYTES,
  ...extra,
});

test('binary: bodyBase64 is served as the exact bytes with its content type and length', async () => {
  const dir = project();
  const mock = createMockServer({ scenariosDir: join(dir, 'scenarios'), fixturesDir: join(dir, 'atrezzo/fixtures') });
  const url = `http://127.0.0.1:${(await mock.listen(0)).port}`;
  try {
    const r = await rawGet(`${url}/api/message`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/x-protobuf');
    assert.equal(r.headers['content-length'], String(BYTES.length));
    assert.deepEqual(r.bytes, BYTES);
    const head = await rawGet(`${url}/api/message`, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-length'], String(BYTES.length));
    assert.equal(head.bytes.length, 0);
  } finally { await mock.close(); }
});

test('binary: bodyFile reads raw bytes next to the fixture and defaults to application/octet-stream', async () => {
  const dir = project();
  const mock = createMockServer({ scenariosDir: join(dir, 'scenarios'), fixturesDir: join(dir, 'atrezzo/fixtures') });
  const url = `http://127.0.0.1:${(await mock.listen(0)).port}`;
  try {
    const r = await rawGet(`${url}/api/blob`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/octet-stream');
    assert.equal(r.headers['content-length'], String(BYTES.length));
    assert.deepEqual(r.bytes, BYTES);
  } finally { await mock.close(); }
});

test('binary: validation rejects ambiguous, malformed, escaping and patched binary fixtures', () => {
  const load = (fixture, scenario = SCENARIO.replace(/  - path: \/api\/blob\n.*\n/, '')) => {
    const dir = tmpProject({ 'scenarios/proto.yaml': scenario, 'atrezzo/fixtures/message.json': JSON.stringify(fixture), 'outside.bin': 'x' });
    return () => loadScenario(join(dir, 'scenarios/proto.yaml'), { fixturesDir: join(dir, 'atrezzo/fixtures') });
  };
  assert.throws(load({ status: 200, body: {}, bodyBase64: B64 }), /use only one of "body", "bodyBase64" or "bodyFile"/);
  assert.throws(load({ status: 200, bodyBase64: 'not base64!' }), /"bodyBase64" must be canonical base64/);
  assert.throws(load({ status: 200, bodyBase64: 42 }), /"bodyBase64" must be canonical base64/);
  assert.throws(load({ status: 200, bodyFile: '../../outside.bin' }), /"bodyFile" must stay inside the fixtures directory/);
  assert.throws(load({ status: 200, bodyFile: 'missing.bin' }), /"bodyFile" .*does not exist/);
  assert.throws(load({ status: 200, bodyBase64: B64 }, SCENARIO.replace('passthrough: { fixture: message }', 'passthrough: { fixture: message, patch: { "a": 1 } }').replace(/  - path: \/api\/blob\n.*\n/, '')),
    /patch cannot be applied to a binary fixture/);
});

const MSW_STUB = `
const handler = (method) => (path, resolver) => ({ method, path, resolver });
export const http = { get: handler('GET'), head: handler('HEAD'), all: handler('ALL'), post: handler('POST'), patch: handler('PATCH'), delete: handler('DELETE'), put: handler('PUT') };
export const HttpResponse = Object.assign(
  function HttpResponse(body, init) { return { body, ...init }; },
  { json: (body, init) => ({ json: true, body, ...init }) },
);
`;

test('binary: the generated msw handlers answer the same bytes, not a JSON string', async () => {
  const dir = project({
    'atrezzo.config.json': JSON.stringify({ version: 1, stack: 'other', runtime: 'msw', scenariosDir: 'scenarios', generatedDir: '.generated' }),
    'node_modules/msw/package.json': JSON.stringify({ name: 'msw', type: 'module', exports: './index.js' }),
    'node_modules/msw/index.js': MSW_STUB,
  });
  const r = cli(['world', join(dir, 'scenarios/proto.yaml'), '--dir', dir]);
  assert.equal(r.code, 0, r.stderr);
  const { handlers } = await import(pathToFileURL(join(dir, '.generated/proto.handlers.mjs')).href);
  const h = handlers.find((x) => x.method === 'GET' && x.path === '*/api/message');
  const res = await h.resolver({ request: new Request('http://localhost/api/message') });
  assert.notEqual(res.json, true, 'not answered through HttpResponse.json');
  assert.ok(res.body instanceof Uint8Array);
  assert.deepEqual(Buffer.from(res.body), BYTES);
  assert.equal(new Headers(res.headers).get('content-type'), 'application/x-protobuf');
});

test('binary: wiremock gets base64Body; prism is reported as degraded for binary bodies', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const dir = project({
    'atrezzo.config.json': JSON.stringify({ version: 1, stack: 'other', runtime: ['wiremock', 'prism'], scenariosDir: 'scenarios', generatedDir: '.generated' }),
  });
  const r = cli(['world', join(dir, 'scenarios/proto.yaml'), '--dir', dir]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Degraded in prism: binary-body/);
  assert.doesNotMatch(r.stdout, /Degraded in wiremock: binary-body/);
  const mappingsDir = join(dir, '.generated/wiremock/proto/mappings');
  const file = readdirSync(mappingsDir).find((f) => f.includes('message'));
  const mapping = JSON.parse(readFileSync(join(mappingsDir, file), 'utf8')).mappings[0];
  assert.equal(mapping.response.base64Body, B64);
  assert.equal(mapping.response.bodyFileName, undefined);
});

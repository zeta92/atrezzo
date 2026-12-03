// Several worlds on one `serve`: a request picks its scenario with the `X-Atrezzo-Scenario` header
// or the `/__world/<name>/…` prefix; without either it gets the default world (unchanged).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createMockServer } from '../scripts/lib/serve.mjs';
import { tmpProject } from './helpers.mjs';
import { getJson, postJson, request } from './helpers/http.mjs';

const world = (name, total) => `name: ${name}
seed: 1
world:
  orders: ${total}
endpoints:
  - path: /api/orders
    entity: orders
writes:
  "POST /api/orders":
    expect: { status: 201, echo: true }
`;

async function start() {
  const dir = tmpProject({
    'scenarios/alpha.yaml': world('alpha', 2),
    'scenarios/beta.yaml': world('beta', 5),
    'scenarios/empty.yaml': world('empty', 0),
  });
  const mock = createMockServer({ scenariosDir: join(dir, 'scenarios'), scenario: 'alpha' });
  const url = `http://127.0.0.1:${(await mock.listen(0)).port}`;
  return { mock, url };
}

test('worlds: no header and no prefix answer the default world, as before', async () => {
  const { mock, url } = await start();
  try {
    const r = await getJson(`${url}/api/orders`);
    assert.equal(r.body.length, 2);
    assert.equal(r.headers.get('x-atrezzo-scenario'), 'alpha');
  } finally { await mock.close(); }
});

test('worlds: the X-Atrezzo-Scenario header and the /__world/<name> prefix pick another world', async () => {
  const { mock, url } = await start();
  try {
    const byHeader = await getJson(`${url}/api/orders`, { headers: { 'x-atrezzo-scenario': 'beta' } });
    assert.equal(byHeader.body.length, 5);
    assert.equal(byHeader.headers.get('x-atrezzo-scenario'), 'beta');
    const byPrefix = await getJson(`${url}/__world/empty/api/orders`);
    assert.equal(byPrefix.status, 200);
    assert.deepEqual(byPrefix.body, []);
    assert.equal(byPrefix.headers.get('x-atrezzo-scenario'), 'empty');
    const detail = await getJson(`${url}/__world/beta/api/orders/5`);
    assert.equal(detail.body.id, 5);
    // header and prefix that agree are fine
    assert.equal((await getJson(`${url}/__world/beta/api/orders`, { headers: { 'x-atrezzo-scenario': 'beta' } })).body.length, 5);
  } finally { await mock.close(); }
});

test('worlds: each world keeps its own writes; a world reset only resets that world', async () => {
  const { mock, url } = await start();
  try {
    assert.equal((await postJson(`${url}/__world/beta/api/orders`, '{}')).status, 201);
    assert.equal((await getJson(`${url}/__world/beta/api/orders`)).body.length, 6);
    assert.equal((await getJson(`${url}/api/orders`)).body.length, 2, 'the default world is untouched');
    assert.equal((await postJson(`${url}/api/orders`, '{}')).status, 201);
    const reset = await postJson(`${url}/__world/beta/__atrezzo/reset`, '');
    assert.equal(reset.status, 200);
    assert.equal(reset.body.scenario, 'beta');
    assert.equal((await getJson(`${url}/__world/beta/api/orders`)).body.length, 5);
    assert.equal((await getJson(`${url}/api/orders`)).body.length, 3, 'the default world keeps its write');
    const state = await getJson(`${url}/__atrezzo/state`, { headers: { 'x-atrezzo-scenario': 'beta' } });
    assert.equal(state.body.scenario, 'beta');
    assert.deepEqual((await getJson(`${url}/__atrezzo/state`)).body.worlds, ['beta']);
  } finally { await mock.close(); }
});

test('worlds: an unknown world is a 404 that names the available ones, not a gap', async () => {
  const { mock, url } = await start();
  try {
    for (const r of [
      await getJson(`${url}/__world/nope/api/orders`),
      await getJson(`${url}/api/orders`, { headers: { 'x-atrezzo-scenario': 'nope' } }),
    ]) {
      assert.equal(r.status, 404);
      assert.match(r.body.error, /unknown world "nope"/);
      assert.deepEqual(r.body.atrezzo.worlds, ['alpha', 'beta', 'empty']);
    }
    assert.deepEqual((await getJson(`${url}/__atrezzo/misses`)).body.misses, []);
  } finally { await mock.close(); }
});

test('worlds: a prefix and a header naming different worlds are rejected as ambiguous', async () => {
  const { mock, url } = await start();
  try {
    const r = await getJson(`${url}/__world/beta/api/orders`, { headers: { 'x-atrezzo-scenario': 'empty' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /ambiguous world: the path prefix names "beta" and X-Atrezzo-Scenario names "empty"/);
    const bad = await getJson(`${url}/__world/beta/__atrezzo/reset`.replace('reset', 'state'));
    assert.equal(bad.body.scenario, 'beta');
    const switching = await postJson(`${url}/__world/beta/__atrezzo/reset`, '{"scenario":"alpha"}');
    assert.equal(switching.status, 400);
    assert.match(switching.body.error, /cannot switch/);
  } finally { await mock.close(); }
});

// A file whose `name:` differs from its file name answers to both aliases.
async function startAliased() {
  const dir = tmpProject({
    'scenarios/alpha.yaml': world('alpha', 2),
    'scenarios/beta-file.yaml': world('beta', 5),
  });
  const mock = createMockServer({ scenariosDir: join(dir, 'scenarios'), scenario: 'alpha' });
  const url = `http://127.0.0.1:${(await mock.listen(0)).port}`;
  return { mock, url };
}

test('worlds: prefix and header naming the same file by different aliases (file name vs name:) are not ambiguous', async () => {
  const { mock, url } = await startAliased();
  try {
    for (const [prefix, header] of [['beta-file', 'beta'], ['beta', 'beta-file']]) {
      const r = await getJson(`${url}/__world/${prefix}/api/orders`, { headers: { 'x-atrezzo-scenario': header } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.length, 5);
      assert.equal(r.headers.get('x-atrezzo-scenario'), 'beta');
    }
    // Both aliases share one world (and its writes).
    assert.equal((await postJson(`${url}/__world/beta-file/api/orders`, '{}')).status, 201);
    assert.equal((await getJson(`${url}/api/orders`, { headers: { 'x-atrezzo-scenario': 'beta' } })).body.length, 6);
    // Different files are still ambiguous, whatever alias names them.
    const amb = await getJson(`${url}/__world/beta-file/api/orders`, { headers: { 'x-atrezzo-scenario': 'alpha' } });
    assert.equal(amb.status, 400);
  } finally { await mock.close(); }
});

test('worlds: the unknown-world 404 and GET /__atrezzo/state list the same accepted aliases (file names and name:)', async () => {
  const { mock, url } = await startAliased();
  try {
    const r = await getJson(`${url}/__world/nope/api/orders`);
    assert.equal(r.status, 404);
    assert.deepEqual(r.body.atrezzo.worlds, ['alpha', 'beta', 'beta-file']);
    const state = await getJson(`${url}/__atrezzo/state`);
    assert.deepEqual(state.body.available, r.body.atrezzo.worlds);
    for (const alias of r.body.atrezzo.worlds) {
      assert.equal((await getJson(`${url}/__world/${alias}/api/orders`)).status, 200, `alias ${alias} is accepted`);
    }
  } finally { await mock.close(); }
});

test('worlds: CORS preflight allows the X-Atrezzo-Scenario request header', async () => {
  const { mock, url } = await start();
  try {
    const r = await request(`${url}/api/orders`, { method: 'OPTIONS' });
    assert.match(r.headers.get('access-control-allow-headers'), /x-atrezzo-scenario/);
  } finally { await mock.close(); }
});

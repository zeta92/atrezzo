// Failures and latency on writes, scoped to one `<METHOD> /path` (and per body case), served by
// `serve` without an external proxy. Status/body failures already exist (`expect`, `cases`);
// these tests pin the new `latency` key and its precedence over `serve --latency`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createMockServer } from '../scripts/lib/serve.mjs';
import { normalizeScenario } from '../scripts/lib/scenario.mjs';
import { parseYaml } from '../scripts/lib/yaml.mjs';
import { tmpProject } from './helpers.mjs';
import { postJson, request } from './helpers/http.mjs';

const SCENARIO = `name: flaky
seed: 1
world:
  orders: { total: 2, fields: { status: [open, closed] } }
endpoints:
  - path: /api/orders
    entity: orders
writes:
  "POST /api/orders":
    latency: 700
    expect: { status: 500, body: { error: "boom" } }
    mutate: false
  "PATCH /api/orders/:id":
    cases:
      - when: { status: closed }
        latency: 300
        expect: { status: 401, body: { error: "session expired" } }
        mutate: false
    expect: { status: 200, echo: true }
  "DELETE /api/orders/:id":
    expect: { status: 204 }
  "POST /api/login":
    latency: 0
    expect: { status: 200, body: { ok: true } }
    mutate: false
`;

async function start(latency = 0) {
  const dir = tmpProject({ 'scenarios/flaky.yaml': SCENARIO });
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  const mock = createMockServer({ scenariosDir: join(dir, 'scenarios'), scenario: 'flaky', latency, sleep });
  const url = `http://127.0.0.1:${(await mock.listen(0)).port}`;
  return { mock, url, waits };
}

test('write latency: a rule-level latency delays that write and answers its declared 500', async () => {
  const { mock, url, waits } = await start();
  try {
    const r = await postJson(`${url}/api/orders`, '{"status":"open"}');
    assert.equal(r.status, 500);
    assert.deepEqual(r.body, { error: 'boom' });
    assert.deepEqual(waits, [700]);
    // reads of the same path keep their own (zero) latency
    await request(`${url}/api/orders`);
    assert.deepEqual(waits, [700]);
  } finally { await mock.close(); }
});

test('write latency: a matched case uses its own latency and status; the fallback has none', async () => {
  const { mock, url, waits } = await start();
  try {
    const hit = await request(`${url}/api/orders/1`, { method: 'PATCH', body: '{"status":"closed"}' });
    assert.equal(hit.status, 401);
    assert.deepEqual(JSON.parse(hit.text), { error: 'session expired' });
    assert.deepEqual(waits, [300]);
    const miss = await request(`${url}/api/orders/1`, { method: 'PATCH', body: '{"status":"open"}' });
    assert.equal(miss.status, 200);
    assert.deepEqual(waits, [300], 'the fallback branch declares no latency and serve --latency is 0');
  } finally { await mock.close(); }
});

test('write latency: it wins over serve --latency, including latency: 0; undeclared writes keep --latency', async () => {
  const { mock, url, waits } = await start(50);
  try {
    await postJson(`${url}/api/login`, '{}');
    assert.deepEqual(waits, [], 'latency: 0 on the write overrides --latency 50');
    await request(`${url}/api/orders/2`, { method: 'DELETE' });
    assert.deepEqual(waits, [50], 'a write without latency waits --latency');
    await postJson(`${url}/api/orders`, '{}');
    assert.deepEqual(waits, [50, 700]);
  } finally { await mock.close(); }
});

test('write latency: validation', () => {
  const bad = (rule) => {
    const text = `name: x\nseed: 1\nworld:\n  orders: 1\nendpoints:\n  - path: /api/orders\n    entity: orders\nwrites:\n  "POST /api/x":\n${rule}\n`;
    try { normalizeScenario(parseYaml(text, 't.yaml'), 't.yaml'); } catch (e) { return e.issues.join('\n'); }
    return '';
  };
  assert.match(bad('    latency: -1\n    expect: { status: 200 }\n    mutate: false'), /writes\[POST \/api\/x\]\.latency": must be an integer between 0 and 60000/);
  assert.match(bad('    latency: 60001\n    expect: { status: 200 }\n    mutate: false'), /\.latency": must be an integer between 0 and 60000/);
  assert.match(bad('    cases:\n      - when: { a: 1 }\n        latency: "slow"\n        expect: { status: 500 }\n        mutate: false'), /cases\[0\]\.latency": must be an integer between 0 and 60000/);
  assert.equal(bad('    latency: 60000\n    expect: { status: 504 }\n    mutate: false'), '');
});

test('write latency: GET /__atrezzo/state lists rule-level write latencies', async () => {
  const { mock, url } = await start();
  try {
    const state = JSON.parse((await request(`${url}/__atrezzo/state`)).text);
    assert.deepEqual(state.latency.writes, { 'POST /api/orders': 700, 'POST /api/login': 0 });
  } finally { await mock.close(); }
});

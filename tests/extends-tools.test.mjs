// `extends` across the tools that read or rewrite a scenario file: `atrezzo record` and `atrezzo harvest`
// see the effective scenario (inherited endpoints included) and write back only the child's own delta,
// keeping `extends:` and leaving the parent untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordEndpoint } from '../scripts/lib/record.mjs';
import { runHarvest } from '../scripts/lib/harvest.mjs';
import { loadScenario } from '../scripts/lib/scenario.mjs';
import { parseYaml } from '../scripts/lib/yaml.mjs';
import { tmpProject } from './helpers.mjs';

const BASE = `name: base
seed: 3
world:
  orders: 2
endpoints:
  - path: /api/orders
    entity: orders
  - path: /api/status
    passthrough:
      fixture: status-live
`;

const CHILD = `name: child
extends: base
world:
  orders: 4
`;

const STATUS_FIXTURE = JSON.stringify({ status: 200, contentType: 'application/json', hasBody: true, body: { ok: true } });

const jsonFetch = (body) => async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function project() {
  return tmpProject({
    'atrezzo/scenarios/base.yaml': BASE,
    'atrezzo/scenarios/child.yaml': CHILD,
    'atrezzo/fixtures/status-live.json': STATUS_FIXTURE,
  });
}

test('record: a child scenario sees inherited endpoints and their passthrough fixture name', async () => {
  const dir = project();
  const res = await recordEndpoint({
    url: 'http://upstream.test/status',
    scenarioFile: 'atrezzo/scenarios/child.yaml',
    endpointPath: '/api/status',
    cwd: dir,
    fetchImpl: jsonFetch({ ok: false }),
  });
  assert.equal(res.scenario, 'child');
  assert.equal(res.fixture, 'status-live', 'the fixture name declared by the parent is reused');
  assert.equal(res.hasPassthrough, true);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'atrezzo/fixtures/status-live.json'), 'utf8')).body, { ok: false });
  assert.equal(readFileSync(join(dir, 'atrezzo/scenarios/child.yaml'), 'utf8'), CHILD, 'without --write the child is untouched');
});

test('record --write: an inherited endpoint gets a child override; a new one is appended to the child; extends is kept', async () => {
  const dir = project();
  await recordEndpoint({
    url: 'http://upstream.test/status',
    scenarioFile: 'atrezzo/scenarios/child.yaml',
    endpointPath: '/api/status',
    fixtureName: 'status-v2',
    write: true,
    cwd: dir,
    fetchImpl: jsonFetch({ ok: true, v: 2 }),
  });
  await recordEndpoint({
    url: 'http://upstream.test/health',
    scenarioFile: 'atrezzo/scenarios/child.yaml',
    endpointPath: '/api/health',
    write: true,
    cwd: dir,
    fetchImpl: jsonFetch({ up: true }),
  });
  assert.equal(readFileSync(join(dir, 'atrezzo/scenarios/base.yaml'), 'utf8'), BASE, 'the parent is never rewritten');
  const child = parseYaml(readFileSync(join(dir, 'atrezzo/scenarios/child.yaml'), 'utf8'));
  assert.equal(child.extends, 'base');
  assert.equal(child.seed, undefined, 'inherited keys are not copied into the child');
  assert.deepEqual(child.world, { orders: 4 });
  assert.deepEqual(child.endpoints, [
    { path: '/api/status', passthrough: { fixture: 'status-v2' } },
    { path: '/api/health', passthrough: { fixture: 'api-health' } },
  ]);
  const eff = loadScenario(join(dir, 'atrezzo/scenarios/child.yaml'));
  assert.deepEqual(eff.endpoints.map((e) => e.path), ['/api/orders', '/api/status', '/api/health']);
  assert.equal(eff.endpoints[1].passthrough.fixture, 'status-v2');
  assert.equal(eff.endpoints[2].passthrough.fixture, 'api-health');
});

test('record: an endpoint neither the child nor its parent declares still needs --write', async () => {
  const dir = project();
  await assert.rejects(
    recordEndpoint({
      url: 'http://upstream.test/x',
      scenarioFile: 'atrezzo/scenarios/child.yaml',
      endpointPath: '/api/nope',
      cwd: dir,
      fetchImpl: jsonFetch({}),
    }),
    /"\/api\/nope" is not declared .*declared: \/api\/orders, \/api\/status/,
  );
});

const HARVEST_BASE = `name: base
seed: 1
world:
  health: 1
endpoints:
  - path: /api/health
    entity: health
`;

function harvestPage() {
  let hit = false;
  return async () => ({
    page: {
      on: () => {},
      off: () => {},
      goto: async (u) => {
        if (hit) return;
        hit = true;
        const base = new URL(u).origin;
        const health = await fetch(`${base}/api/health`);
        assert.equal(health.status, 200, 'the inherited endpoint answers: it is not a gap');
        await fetch(`${base}/api/widgets`);
      },
    },
    close: async () => {},
  });
}

test('harvest: a child scenario is served with its parent; --write adds only the discovered delta to the child', async () => {
  const childText = 'name: child\nextends: base\n';
  const dir = tmpProject({ 's/base.yaml': HARVEST_BASE, 's/child.yaml': childText });
  const res = await runHarvest({ url: '/', scenarioFile: 's/child.yaml', write: true, cwd: dir, pageFactory: harvestPage() });
  assert.deepEqual(res.discovered.map((d) => d.path), ['/api/widgets']);
  assert.equal(readFileSync(join(dir, 's/base.yaml'), 'utf8'), HARVEST_BASE, 'the parent is never rewritten');
  const child = parseYaml(readFileSync(join(dir, 's/child.yaml'), 'utf8'));
  assert.equal(child.extends, 'base');
  assert.equal(child.seed, undefined);
  assert.deepEqual(Object.keys(child.world), ['widgets'], 'the inherited world is not copied');
  assert.deepEqual(child.endpoints.map((e) => e.path), ['/api/widgets']);
  const eff = loadScenario(join(dir, 's/child.yaml'));
  assert.deepEqual(eff.endpoints.map((e) => e.path), ['/api/health', '/api/widgets']);
});

test('harvest without --write: the temporary copy is the child form (extends kept), the original is untouched', async () => {
  const childText = 'name: child\nextends: base\n';
  const dir = tmpProject({ 's/base.yaml': HARVEST_BASE, 's/child.yaml': childText });
  const res = await runHarvest({ url: '/', scenarioFile: 's/child.yaml', cwd: dir, pageFactory: harvestPage() });
  try {
    assert.equal(res.written, null);
    assert.equal(readFileSync(join(dir, 's/child.yaml'), 'utf8'), childText);
    const preview = parseYaml(res.yaml);
    assert.equal(preview.extends, 'base');
    assert.deepEqual(preview.endpoints.map((e) => e.path), ['/api/widgets']);
    assert.equal(readFileSync(res.tempFile, 'utf8'), res.yaml);
    // The preview, put next to the parent, loads to the same effective scenario harvest served.
    writeFileSync(join(dir, 's/child.yaml'), res.yaml);
    assert.deepEqual(loadScenario(join(dir, 's/child.yaml')).endpoints.map((e) => e.path), ['/api/health', '/api/widgets']);
  } finally {
    rmSync(join(res.tempFile, '..'), { recursive: true, force: true });
  }
});

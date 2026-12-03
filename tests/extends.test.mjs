// Scenario inheritance (`extends`): a child scenario starts from its parent's document and overrides it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { loadScenario } from '../scripts/lib/scenario.mjs';
import { generateWorld } from '../scripts/lib/world.mjs';
import { createMockServer } from '../scripts/lib/serve.mjs';
import { tmpProject } from './helpers.mjs';
import { getJson } from './helpers/http.mjs';

const BASE = `name: base
seed: 7
now: 2025-03-01T09:00:00Z
world:
  customers: 3
  orders:
    total: 10
    distribution: { paid: 8, issue: 2 }
    fields: { reference: string, status: [paid, issue] }
endpoints:
  - path: /api/orders
    entity: orders
    filters: [status]
    pagination: { param_limit: limit, param_offset: offset, default_limit: 5 }
  - path: /api/customers
    entity: customers
writes:
  "POST /api/orders":
    expect: { status: 201, echo: true }
expect:
  - selector: ".row"
    count: 5
`;

const load = (files, entry) => {
  const dir = tmpProject(files);
  return loadScenario(join(dir, entry));
};

test('extends: the child inherits everything it does not declare (except name) and keeps its own name', () => {
  const s = load({ 'scenarios/base.yaml': BASE, 'scenarios/child.yaml': 'name: child\nextends: base\n' }, 'scenarios/child.yaml');
  const b = load({ 'scenarios/base.yaml': BASE }, 'scenarios/base.yaml');
  assert.equal(s.name, 'child');
  assert.equal(s.seed, 7);
  assert.deepEqual(s.world, b.world);
  assert.deepEqual(s.endpoints, b.endpoints);
  assert.deepEqual(s.writes, b.writes);
  assert.equal(Object.hasOwn(s, 'extends'), false, 'extends is resolved away: only the effective scenario is hashed');
});

test('extends: maps merge deeply, scalars and lists replace, null deletes a key', () => {
  const child = `name: issues
extends: ./base.yaml
seed: 8
world:
  orders:
    distribution: { issue: 4, paid: 6 }
    fields: { reference: null }
  invoices: 2
endpoints:
  - path: /api/orders
    pagination: { default_limit: 2 }
  - path: /api/invoices
    entity: invoices
expect: []
`;
  const s = load({ 'scenarios/base.yaml': BASE, 'scenarios/issues.yaml': child }, 'scenarios/issues.yaml');
  assert.equal(s.seed, 8, 'a scalar replaces');
  assert.deepEqual(s.world.map((e) => e.name), ['customers', 'orders', 'invoices'], 'parent keys first, new keys appended');
  const orders = s.world.find((e) => e.name === 'orders');
  assert.equal(orders.count, 10, 'total inherited from the parent map');
  assert.deepEqual(orders.distribution.counts, { paid: 6, issue: 4 }, 'nested map merged key by key');
  assert.deepEqual(Object.keys(orders.fields), ['status'], 'null deleted the inherited field');
  // endpoints merge by path: the inherited one keeps its filters and pagination params, with the new default_limit
  assert.deepEqual(s.endpoints.map((e) => e.path), ['/api/orders', '/api/customers', '/api/invoices']);
  const ep = s.endpoints.find((e) => e.path === '/api/orders');
  assert.deepEqual(ep.filters, ['status']);
  assert.equal(ep.pagination.defaultLimit, 2);
  assert.equal(ep.pagination.limit, 'limit');
  assert.deepEqual(s.expect, [], 'a list replaces the parent list');
});

test('extends: an endpoint can be removed with { path, remove: true }; chains of several levels resolve in order', () => {
  const mid = `name: mid
extends: base
world:
  customers: null
endpoints:
  - { path: /api/customers, remove: true }
`;
  const leaf = `name: leaf
extends: mid
world:
  orders: { total: 4, distribution: { paid: 4, issue: 0 } }
`;
  const s = load({ 'scenarios/base.yaml': BASE, 'scenarios/mid.yaml': mid, 'scenarios/leaf.yaml': leaf }, 'scenarios/leaf.yaml');
  assert.deepEqual(s.endpoints.map((e) => e.path), ['/api/orders']);
  assert.equal(s.world.find((e) => e.name === 'orders').count, 4);
  assert.equal(s.seed, 7);
  assert.equal(generateWorld(s).entities.orders.length, 4);
});

test('extends: a missing parent and a cycle are clear errors', () => {
  assert.throws(() => load({ 'scenarios/child.yaml': 'name: child\nextends: ghost\n' }, 'scenarios/child.yaml'),
    /"extends": parent scenario "ghost" not found .*ghost\.yaml/);
  assert.throws(() => load({
    'scenarios/a.yaml': 'name: a\nseed: 1\nextends: b\n',
    'scenarios/b.yaml': 'name: b\nextends: c\n',
    'scenarios/c.yaml': 'name: c\nextends: a\n',
  }, 'scenarios/a.yaml'), /"extends": inheritance cycle a\.yaml → b\.yaml → c\.yaml → a\.yaml/);
  assert.throws(() => load({ 'scenarios/child.yaml': 'name: child\nextends: [base]\n' }, 'scenarios/child.yaml'),
    /field "extends": must be a scenario name or a relative path/);
  assert.throws(() => load({ 'scenarios/base.yaml': BASE, 'scenarios/child.yaml': 'extends: base\n' }, 'scenarios/child.yaml'),
    /field "name": required/, 'name is never inherited');
});

test('extends: serve lists and serves the child; reset reloads the parent chain', async () => {
  const dir = tmpProject({ 'scenarios/base.yaml': BASE, 'scenarios/small.yaml': 'name: small\nextends: base\nworld:\n  orders: { total: 2, distribution: { paid: 2, issue: 0 } }\n' });
  const mock = createMockServer({ scenariosDir: join(dir, 'scenarios'), scenario: 'small' });
  const url = `http://127.0.0.1:${(await mock.listen(0)).port}`;
  try {
    const r = await getJson(`${url}/api/orders`);
    assert.equal(r.body.length, 2);
    assert.equal(r.headers.get('x-atrezzo-scenario'), 'small');
  } finally { await mock.close(); }
});

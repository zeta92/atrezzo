// `world.<entity>.ids: uuid`: deterministic UUID primary keys derived from the scenario seed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScenario } from '../scripts/lib/scenario.mjs';
import { parseYaml } from '../scripts/lib/yaml.mjs';
import { generateWorld, checkIntegrity } from '../scripts/lib/world.mjs';
import { createEngine } from '../scripts/lib/contract.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const yaml = (seed = 11, ids = 'uuid') => `name: uuids
seed: ${seed}
world:
  accounts: { total: 4, ids: ${ids}, fields: { name: string } }
  invoices: { total: 6, ref: accounts, fields: { amount: integer } }
endpoints:
  - path: /api/accounts
    entity: accounts
  - path: /api/invoices
    entity: invoices
    filters: [account_id]
`;
const scenario = (text) => normalizeScenario(parseYaml(text, 't.yaml'), 't.yaml');

test('ids: uuid gives every row a distinct v4-shaped UUID', () => {
  const d = generateWorld(scenario(yaml()));
  const ids = d.entities.accounts.map((r) => r.id);
  assert.equal(ids.length, 4);
  for (const id of ids) assert.match(id, UUID_RE);
  assert.equal(new Set(ids).size, 4);
});

test('ids: uuid is stable for the same seed and changes with the seed', () => {
  const a = generateWorld(scenario(yaml(11))).entities.accounts.map((r) => r.id);
  const b = generateWorld(scenario(yaml(11))).entities.accounts.map((r) => r.id);
  const c = generateWorld(scenario(yaml(12))).entities.accounts.map((r) => r.id);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('ids: uuid leaves the other fields and entities exactly as without ids', () => {
  const plain = generateWorld(scenario(yaml(11, '~').replace(', ids: ~', '')));
  const uuid = generateWorld(scenario(yaml(11)));
  assert.deepEqual(uuid.entities.accounts.map(({ id: _i, ...r }) => r), plain.entities.accounts.map(({ id: _i, ...r }) => r));
  assert.deepEqual(uuid.entities.invoices.map(({ account_id: _a, ...r }) => r), plain.entities.invoices.map(({ account_id: _a, ...r }) => r));
});

test('ids: uuid foreign keys point at the generated UUIDs; detail and filters work', () => {
  const d = generateWorld(scenario(yaml()));
  assert.deepEqual(checkIntegrity(d), []);
  const ids = new Set(d.entities.accounts.map((r) => r.id));
  for (const inv of d.entities.invoices) assert.ok(ids.has(inv.account_id));
  const engine = createEngine(d);
  const first = d.entities.accounts[0].id;
  const detail = engine.handle({ method: 'GET', pathname: `/api/accounts/${first}`, query: new URLSearchParams() });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.id, first);
  const filtered = engine.handle({ method: 'GET', pathname: '/api/invoices', query: new URLSearchParams({ account_id: first }) });
  assert.ok(filtered.body.every((r) => r.account_id === first));
});

test('ids: uuid survives an engine reset unchanged', () => {
  const d = generateWorld(scenario(yaml()));
  const engine = createEngine(d);
  const before = engine.handle({ method: 'GET', pathname: '/api/accounts', query: new URLSearchParams() }).body.map((r) => r.id);
  engine.reset();
  const after = engine.handle({ method: 'GET', pathname: '/api/accounts', query: new URLSearchParams() }).body.map((r) => r.id);
  assert.deepEqual(after, before);
});

test('ids: any other string is still rejected with the existing message', () => {
  assert.throws(() => scenario(yaml(11, 'uuidv7')), (e) => e.issues.some((i) => /accounts\.ids.*must be a list of explicit ids .*or "uuid"/.test(i)));
});

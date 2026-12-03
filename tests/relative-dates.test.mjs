// Relative dates (`now+2d`, `now-3h`, `now+1w-12h`) in scenario values, resolved against the
// scenario clock (`now:`), serialized as ISO 8601 UTC with milliseconds. Deterministic: no wall clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScenario, resolveRelativeDate } from '../scripts/lib/scenario.mjs';
import { parseYaml } from '../scripts/lib/yaml.mjs';
import { generateWorld } from '../scripts/lib/world.mjs';
import { createEngine } from '../scripts/lib/contract.mjs';

const NOW = Date.parse('2025-03-01T09:00:00Z');

test('relative dates: the grammar resolves against the given clock in UTC', () => {
  assert.equal(resolveRelativeDate('now+2d', NOW), '2025-03-03T09:00:00.000Z');
  assert.equal(resolveRelativeDate('now-3h', NOW), '2025-03-01T06:00:00.000Z');
  assert.equal(resolveRelativeDate('now+90m', NOW), '2025-03-01T10:30:00.000Z');
  assert.equal(resolveRelativeDate('now-45s', NOW), '2025-03-01T08:59:15.000Z');
  assert.equal(resolveRelativeDate('now+1w-12h', NOW), '2025-03-07T21:00:00.000Z');
  assert.equal(resolveRelativeDate('now+0d', NOW), '2025-03-01T09:00:00.000Z');
  // days are exactly 24 h (no DST, no calendar months): crossing a DST date changes nothing
  assert.equal(resolveRelativeDate('now+30d', Date.parse('2025-03-20T12:00:00Z')), '2025-04-19T12:00:00.000Z');
});

test('relative dates: anything that is not exactly the grammar stays a literal string', () => {
  for (const s of ['now', 'NOW+2d', 'now + 2d', 'now+2', 'now+2y', 'now+2mo', 'now+-2d', 'tomorrow', 'now+2d ', 'x now+2d']) {
    assert.equal(resolveRelativeDate(s, NOW), null, s);
  }
});

const SCENARIO = `name: fresh
seed: 3
now: 2025-03-01T09:00:00Z
world:
  tokens:
    total: 2
    fields: { label: string }
    values: { expires_at: [now+2d, now-3h] }
    values_order: cycle
endpoints:
  - path: /api/tokens
    entity: tokens
  - path: /api/session
    entity: tokens
    shape: object
    error: { status: 401, body: { error: expired, at: now-1h } }
writes:
  "POST /api/refresh":
    expect: { status: 200, body: { expires_at: now+15m, note: now } }
    mutate: false
`;

test('relative dates: values, write bodies and error bodies are resolved; bare "now" is untouched', () => {
  const s = normalizeScenario(parseYaml(SCENARIO, 't.yaml'), 't.yaml');
  const rows = generateWorld(s).entities.tokens;
  assert.deepEqual(rows.map((r) => r.expires_at), ['2025-03-03T09:00:00.000Z', '2025-03-01T06:00:00.000Z']);
  const engine = createEngine(generateWorld(s));
  const w = engine.handle({ method: 'POST', pathname: '/api/refresh', query: new URLSearchParams(), body: {} });
  assert.deepEqual(w.body, { expires_at: '2025-03-01T09:15:00.000Z', note: 'now' });
  const e = engine.handle({ method: 'GET', pathname: '/api/session', query: new URLSearchParams() });
  assert.deepEqual(e.body, { error: 'expired', at: '2025-03-01T08:00:00.000Z' });
});

test('relative dates: same now ⇒ same values and hash; another now moves every value with it', () => {
  const a = generateWorld(normalizeScenario(parseYaml(SCENARIO, 't.yaml'), 't.yaml'));
  const b = generateWorld(normalizeScenario(parseYaml(SCENARIO, 't.yaml'), 't.yaml'));
  assert.equal(a.hash, b.hash);
  const c = generateWorld(normalizeScenario(parseYaml(SCENARIO.replace('now: 2025-03-01T09:00:00Z', 'now: 2026-01-01T00:00:00Z'), 't.yaml'), 't.yaml'));
  assert.deepEqual(c.entities.tokens.map((r) => r.expires_at), ['2026-01-03T00:00:00.000Z', '2025-12-31T21:00:00.000Z']);
  assert.notEqual(c.hash, a.hash);
});

test('relative dates: the default clock is the documented DEFAULT_NOW; name and now are never rewritten', () => {
  const s = normalizeScenario(parseYaml('name: d\nseed: 1\nworld:\n  things: { total: 1, values: { at: [now+1d] } }\nendpoints:\n  - path: /api/things\n    entity: things\n', 't.yaml'), 't.yaml');
  assert.equal(generateWorld(s).entities.things[0].at, '2025-01-16T09:00:00.000Z');
  assert.throws(() => normalizeScenario(parseYaml('name: d\nseed: 1\nnow: now+1d\nworld:\n  things: 1\nendpoints:\n  - path: /api/things\n    entity: things\n', 't.yaml'), 't.yaml'),
    /field "now": must be an ISO 8601 date/);
});

test('relative dates: an offset outside the representable date range is a scenario error', () => {
  assert.throws(() => normalizeScenario(parseYaml('name: d\nseed: 1\nworld:\n  things: { total: 1, values: { at: [now+999999999999d] } }\nendpoints:\n  - path: /api/things\n    entity: things\n', 't.yaml'), 't.yaml'),
    /field "world\.things\.values\.at\[0\]": relative date "now\+999999999999d" is outside the representable date range/);
});

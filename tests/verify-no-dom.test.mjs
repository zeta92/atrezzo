// Verification without a DOM (native apps): `verify --no-dom` / flow `dom: false` skips selector-only
// assertions explicitly, keeps the HTTP/mock `data` checks, and never reports the UI as verified.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { loadFlow } from '../scripts/lib/scenario.mjs';
import { createMockServer } from '../scripts/lib/serve.mjs';
import { runVerify, formatReport } from '../scripts/lib/verify.mjs';
import { SCENARIO, FLOW, tmpProject, cliAsync } from './helpers.mjs';

let dir; let mock; let url;
before(async () => {
  dir = tmpProject({
    'scenarios/conciliacion.yaml': SCENARIO,
    'flow.yaml': FLOW, // step 1: a selector-only assertion; step 2: two `data` assertions
    'flow-ko.yaml': FLOW.replace('GET /api/orders?limit=12', 'GET /api/orders?limit=11'),
    'flow-dom-false.yaml': `dom: false\n${FLOW}`,
    'flow-only-dom.yaml': FLOW.replace(/^scenario: .*\n/, '').replace(/  - screen: lista[\s\S]*$/, ''), // no scenario: only the chip
  });
  mock = createMockServer({ scenariosDir: join(dir, 'scenarios') });
  url = `http://127.0.0.1:${(await mock.listen(0)).port}`;
});
after(() => mock.close());

test('no-dom: selector-only assertions are SKIP (not OK), data assertions are checked, exit 0', async () => {
  const r = await runVerify(loadFlow(join(dir, 'flow.yaml')), { url, driver: 'http', skipDom: true });
  const chip = r.rows.find((x) => x.expect.selector === '[data-testid=customer-chip]');
  assert.equal(chip.status, 'SKIP');
  assert.match(chip.note, /DOM assertion skipped \(--no-dom\): the UI was not verified/);
  assert.deepEqual(r.rows.filter((x) => x.expect.data).map((x) => x.status), ['OK', 'OK']);
  assert.equal(r.exitCode, 0);
  assert.equal(r.dom, 'skipped');
  assert.equal(r.skipped, 1);
  assert.ok(r.warnings.some((w) => /1 DOM assertion skipped .*HTTP\/mock data only, not the UI/.test(w)));
  const text = formatReport(r);
  assert.match(text, /2 OK · 0 KO · 0 not verified · 1 skipped \(DOM\) → GREEN \(HTTP\/data only; UI not verified\)/);
  assert.doesNotMatch(text, /3 OK/);
});

test('no-dom: a failing data assertion is still RED', async () => {
  const r = await runVerify(loadFlow(join(dir, 'flow-ko.yaml')), { url, driver: 'http', skipDom: true });
  assert.equal(r.exitCode, 1);
});

test('no-dom: when every assertion is DOM-only nothing was verified ⇒ exit 2, never green', async () => {
  const r = await runVerify(loadFlow(join(dir, 'flow-only-dom.yaml')), { url, driver: 'http', skipDom: true });
  assert.ok(r.rows.every((x) => x.status === 'SKIP'));
  assert.equal(r.exitCode, 2);
  assert.match(formatReport(r), /NOT VERIFIED/);
});

test('no-dom: without the option the http driver keeps reporting selector-only rows as N/V (exit 2)', async () => {
  const r = await runVerify(loadFlow(join(dir, 'flow.yaml')), { url, driver: 'http' });
  assert.equal(r.rows.find((x) => x.expect.selector === '[data-testid=customer-chip]').status, 'N/V');
  assert.equal(r.exitCode, 2);
  assert.equal(r.dom, undefined);
});

test('no-dom: the flow can commit it as dom: false; dom must be a boolean', async () => {
  const flow = loadFlow(join(dir, 'flow-dom-false.yaml'));
  assert.equal(flow.dom, false);
  const r = await runVerify(flow, { url, driver: 'http' });
  assert.equal(r.exitCode, 0);
  assert.equal(r.skipped, 1);
  const bad = tmpProject({ 'scenarios/conciliacion.yaml': SCENARIO, 'f.yaml': `dom: "no"\n${FLOW}` });
  assert.throws(() => loadFlow(join(bad, 'f.yaml')), /field "dom": must be true or false/);
});

test('no-dom: rejected with the playwright driver (a browser run must check the DOM)', async () => {
  await assert.rejects(runVerify(loadFlow(join(dir, 'flow.yaml')), { url, driver: 'playwright', skipDom: true }), /--no-dom \(or flow dom: false\) requires --driver http/);
});

test('no-dom: CLI flag end to end', async () => {
  const r = await cliAsync(['verify', join(dir, 'flow.yaml'), '--url', url, '--driver', 'http', '--no-dom'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /SKIP/);
  assert.match(r.stdout, /UI not verified/);
});

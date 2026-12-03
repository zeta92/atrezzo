// doctor: the Node version against the supported range, and the requested port (free, taken by an
// atrezzo serve, or taken by something else) with an actionable diagnosis. serve reuses the diagnosis.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { nodeCheck, checkPort, NODE_SUPPORTED } from '../scripts/lib/doctor.mjs';
import { createMockServer } from '../scripts/lib/serve.mjs';
import { cliAsync, tmpProject, SMALL } from './helpers.mjs';

const hold = () => new Promise((ok) => { const s = createServer((_, res) => res.end('x')); s.listen(0, '127.0.0.1', () => ok(s)); });

test('doctor node: reports the version and the supported range; below the minimum is an error', () => {
  assert.equal(NODE_SUPPORTED.min, 22);
  const ok = nodeCheck('24.23.0');
  assert.equal(ok.level, 'ok');
  assert.equal(ok.label, 'Node 24.23.0 (supported: >= 22; CI tests 22 and 24)');
  const old = nodeCheck('20.11.1');
  assert.equal(old.level, 'error');
  assert.match(old.label, /Node 20\.11\.1 \(supported: >= 22/);
  assert.match(old.detail, /atrezzo needs Node >= 22 .*install Node 22 or 24/);
  const newer = nodeCheck('26.0.0');
  assert.equal(newer.level, 'ok');
  assert.match(newer.detail, /newer than the versions CI tests \(22, 24\)/);
});

test('doctor port: a free port is ok', async () => {
  const s = await hold();
  const { port } = s.address();
  await new Promise((ok) => s.close(ok));
  const c = await checkPort(port, '127.0.0.1');
  assert.equal(c.level, 'ok');
  assert.equal(c.label, `port ${port} free on 127.0.0.1`);
});

test('doctor port: a port taken by another process is named with what to do', async () => {
  const s = await hold();
  const { port } = s.address();
  try {
    const c = await checkPort(port, '127.0.0.1');
    assert.equal(c.level, 'error');
    assert.equal(c.code, 'EADDRINUSE');
    assert.equal(c.label, `port ${port} is in use on 127.0.0.1 (EADDRINUSE) by a process that is not atrezzo serve`);
    assert.match(c.detail, new RegExp(`lsof -nP -iTCP:${port} -sTCP:LISTEN`));
    assert.match(c.detail, /--port <free port>|mock\.port/);
  } finally { await new Promise((ok) => s.close(ok)); }
});

test('doctor port: a port taken by atrezzo serve says which scenario it serves', async () => {
  const dir = tmpProject({ 'scenarios/pequeno.yaml': SMALL });
  const mock = createMockServer({ scenariosDir: join(dir, 'scenarios') });
  const { port } = await mock.listen(0);
  try {
    const c = await checkPort(port, '127.0.0.1');
    assert.equal(c.level, 'error');
    assert.match(c.label, new RegExp(`port ${port} is in use on 127\\.0\\.0\\.1 \\(EADDRINUSE\\) by atrezzo serve \\(scenario "pequeno"\\)`));
    assert.match(c.detail, /already running: reuse it .*POST \/__atrezzo\/reset/);
  } finally { await mock.close(); }
});

test('CLI doctor --port: an occupied port fails with the diagnosis; serve on it explains instead of a bare code', async () => {
  const s = await hold();
  const { port } = s.address();
  const dir = tmpProject({ 'atrezzo.config.json': JSON.stringify({ runtime: 'builtin', scenariosDir: 'scenarios' }), 'scenarios/pequeno.yaml': SMALL });
  try {
    const d = await cliAsync(['doctor', '--port', String(port)], dir);
    assert.equal(d.code, 3, d.stdout + d.stderr);
    assert.match(d.stdout, /ERROR port \d+ is in use on 127\.0\.0\.1 \(EADDRINUSE\)/);
    assert.match(d.stdout, /OK {4}Node \d+\.\d+\.\d+ \(supported: >= 22/);
    const sv = await cliAsync(['serve', '--port', String(port)], dir);
    assert.equal(sv.code, 2);
    assert.match(sv.stderr, /Cannot listen on 127\.0\.0\.1:\d+: port \d+ is in use .*by a process that is not atrezzo serve/);
    assert.match(sv.stderr, /lsof -nP -iTCP:\d+ -sTCP:LISTEN/);
  } finally { await new Promise((ok) => s.close(ok)); }
});

test('CLI doctor without --port only warns about the configured port', async () => {
  const s = await hold();
  const { port } = s.address();
  const dir = tmpProject({ 'atrezzo.config.json': JSON.stringify({ runtime: 'builtin', scenariosDir: 'scenarios', mock: { port } }), 'scenarios/pequeno.yaml': SMALL });
  try {
    const d = await cliAsync(['doctor'], dir);
    assert.equal(d.code, 0, d.stdout + d.stderr);
    assert.match(d.stdout, /WARN {2}port \d+ is in use/);
  } finally { await new Promise((ok) => s.close(ok)); }
});

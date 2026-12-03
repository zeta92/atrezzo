// Finite SSE streams: `count` (emit N events then close), `retry` (SSE reconnection hint) and
// `delay` (wait before the first event). Timing assertions are lower bounds plus ordering.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createMockServer } from '../scripts/lib/serve.mjs';
import { normalizeScenario } from '../scripts/lib/scenario.mjs';
import { parseYaml } from '../scripts/lib/yaml.mjs';
import { tmpProject } from './helpers.mjs';

const yaml = (cfg) => `name: feed
seed: 1
world:
  customers: 1
endpoints:
  - path: /api/customers
    entity: customers
streams:
  "/api/feed":
${cfg.split('\n').map((l) => `    ${l}`).join('\n')}
`;

/** Reads the raw SSE body chunk by chunk, timestamping each chunk, until the server closes it. */
function readChunks(url) {
  return new Promise((ok, ko) => {
    const t0 = performance.now();
    const chunks = [];
    const req = get(url, (res) => {
      const headersAt = performance.now() - t0;
      res.setEncoding('utf8');
      res.on('data', (c) => chunks.push({ at: performance.now() - t0, text: c }));
      res.on('end', () => ok({ status: res.statusCode, headers: res.headers, headersAt, chunks, endedAt: performance.now() - t0 }));
      res.on('error', ko);
    });
    req.on('error', ko);
  });
}

async function serve(cfg) {
  const dir = tmpProject({ 'scenarios/feed.yaml': yaml(cfg) });
  const mock = createMockServer({ scenariosDir: join(dir, 'scenarios'), scenario: 'feed' });
  const url = `http://127.0.0.1:${(await mock.listen(0)).port}`;
  return { mock, url };
}

const SLACK = 5;

test('streams: count emits exactly N events cycling through events, then the server closes', async () => {
  const { mock, url } = await serve('interval: 20\ncount: 5\nevents:\n  - { n: a }\n  - { n: b }');
  try {
    const r = await readChunks(`${url}/api/feed`);
    assert.equal(r.status, 200);
    const text = r.chunks.map((c) => c.text).join('');
    assert.equal(text, ['a', 'b', 'a', 'b', 'a'].map((n) => `data: {"n":"${n}"}\n\n`).join(''));
    // a real stream: the events arrive in separate chunks, spread over time, not one buffered body
    assert.ok(r.chunks.length >= 5, `got ${r.chunks.length} chunks`);
    assert.ok(r.chunks.at(-1).at - r.chunks[0].at >= 4 * 20 - SLACK, 'events are spaced by interval');
  } finally { await mock.close(); }
});

test('streams: retry is sent first as "retry: <ms>", and delay holds the first event back', async () => {
  const { mock, url } = await serve('interval: 10\ndelay: 150\nretry: 3000\nevents:\n  - { n: 1 }\n  - { n: 2 }');
  try {
    const r = await readChunks(`${url}/api/feed`);
    const text = r.chunks.map((c) => c.text).join('');
    assert.equal(text, 'retry: 3000\n\ndata: {"n":1}\n\ndata: {"n":2}\n\n');
    // the retry line is its own first frame (not coalesced with data); the first data frame waits for `delay`
    assert.equal(r.chunks[0].text, 'retry: 3000\n\n');
    const firstData = r.chunks.find((c) => c.text.includes('data:'));
    assert.ok(firstData.at >= 150 - SLACK, `first event after ${firstData.at.toFixed(1)} ms, expected >= 150`);
  } finally { await mock.close(); }
});

test('streams: delay: 0 sends the first event immediately; without delay the first waits one interval (unchanged)', async () => {
  // A huge interval and a wide margin: with `delay: 0` the single event (and the close right after
  // it) arrive at once, so the test stays fast; were `delay: 0` ignored, the first event would wait
  // the full 10 s interval and blow far past the 5 s bound, however loaded the machine is.
  const INTERVAL = 10_000;
  const a = await serve(`interval: ${INTERVAL}\ndelay: 0\nevents:\n  - { n: 1 }`);
  try {
    const r = await readChunks(`${a.url}/api/feed`);
    assert.equal(r.chunks.map((c) => c.text).join(''), 'data: {"n":1}\n\n');
    assert.ok(r.chunks[0].at < INTERVAL / 2, `first event after ${r.chunks[0].at.toFixed(1)} ms, expected well under the ${INTERVAL} ms interval`);
  } finally { await a.mock.close(); }
  const b = await serve('interval: 120\nevents:\n  - { n: 1 }');
  try {
    const r = await readChunks(`${b.url}/api/feed`);
    assert.ok(r.chunks[0].at >= 120 - SLACK);
  } finally { await b.mock.close(); }
});

test('streams: the response ends right after the last event (no trailing wait)', async () => {
  const { mock, url } = await serve('interval: 400\ndelay: 0\ncount: 1\nevents:\n  - { n: 1 }');
  try {
    const r = await readChunks(`${url}/api/feed`);
    assert.ok(r.endedAt - r.chunks.at(-1).at < 200, `closed ${(r.endedAt - r.chunks.at(-1).at).toFixed(1)} ms after the last event`);
  } finally { await mock.close(); }
});

test('streams: validation of count, retry and delay', () => {
  const bad = (cfg) => {
    try { normalizeScenario(parseYaml(yaml(cfg), 't.yaml'), 't.yaml'); } catch (e) { return e.issues.join('\n'); }
    return '';
  };
  assert.match(bad('interval: 10\ncount: 0\nevents: [1]'), /streams\[\/api\/feed\]\.count": must be an integer >= 1/);
  assert.match(bad('interval: 10\ncount: 1.5\nevents: [1]'), /\.count": must be an integer >= 1/);
  assert.match(bad('interval: 10\ncount: 3\nloop: true\nevents: [1]'), /\.count": cannot be combined with loop: true/);
  assert.match(bad('interval: 10\nretry: -1\nevents: [1]'), /\.retry": must be an integer >= 0/);
  assert.match(bad('interval: 10\ndelay: "1s"\nevents: [1]'), /\.delay": must be an integer >= 0/);
  assert.equal(bad('interval: 10\ncount: 3\nretry: 0\ndelay: 0\nevents: [1]'), '');
  // absent keys keep the normalized stream (and the scenario hash) exactly as before
  const s = normalizeScenario(parseYaml(yaml('interval: 10\nevents: [1]'), 't.yaml'), 't.yaml');
  assert.deepEqual(s.streams[0], { path: '/api/feed', interval: 10, events: [1], loop: false });
});

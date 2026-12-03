#!/usr/bin/env node
// atrezzo CLI.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { resolve, join, relative, dirname } from 'node:path';
import { AtrezzoError, EXIT } from './lib/errors.mjs';
import { loadConfig, runtimeList } from './lib/config.mjs';
import { degradations, renderCapabilities, STATE_LABEL } from './lib/capabilities.mjs';
import { loadScenario, loadFlow, MAX_LATENCY, embedLabel } from './lib/scenario.mjs';
import { generateWorld, checkIntegrity } from './lib/world.mjs';
import { writeGenerated } from './lib/codegen.mjs';
import { createMockServer } from './lib/serve.mjs';
import { runVerify, formatReport } from './lib/verify.mjs';
import { checkPort, doctor } from './lib/doctor.mjs';
import { runInit } from './lib/init.mjs';
import { emitRuntimes, parseRuntimeList, rankRuntimes, SERVABLE, getAdapter } from './lib/runtimes/index.mjs';
import { detectWorkspace, projectContext } from './lib/project.mjs';
import { flowRequests } from './lib/flows.mjs';
import { runImport, formatImportReport, loadSpec } from './lib/openapi.mjs';
import { createMissStore, missesFile, hintFor, formatMisses } from './lib/misses.mjs';
import { parseHeaderArgs, headerLines } from './lib/headers.mjs';
import { parseStorageJson } from './lib/storage.mjs';
import { runHarvest, formatHarvestReport } from './lib/harvest.mjs';
import { recordEndpoint, formatRecordReport } from './lib/record.mjs';
import { resolveEffectiveDirs } from './lib/passthrough.mjs';

const HELP = `atrezzo — API mocks from application states

Usage: atrezzo <command> [options]

Commands:
  init [--dir .] [--runtime auto|builtin|msw|supabase|prism|wiremock] [--front <path> --backend <path>] [--contract <spec>]
       [--install] [--force]
      Detects monorepo/front-back folders and the runtime (prints what it found, why, and the alternatives),
      then writes atrezzo.config.json. With two front ends or none, asks for --front/--backend (exit 2).
      --runtime takes several, comma-separated (msw,supabase). --install adds msw and yaml if missing.
  world <scenario.yaml> [--out <dir>] [--strict]
      Generates the world and always writes <generatedDir>/<scenario>.json and runtime.mjs (source of truth);
      then whatever each configured runtime needs: msw handlers · supabase seed.sql/reset.sh ·
      prism <scenario>.openapi.yaml · wiremock mappings/ + __files/ · builtin nothing else.
      Prints "Degraded in <runtime>" for each capability the scenario uses that a configured runtime does
      not reproduce. --strict turns that into exit 3, checked before anything is written.
  serve [--scenario <name>] [--port 4010] [--host 127.0.0.1] [--static <dir>] [--scenarios <dir>] [--fixtures <dir>] [--runtime builtin]
        [--on-miss log|stub] [--latency <ms>]
      HTTP server with the projections (builtin/msw runtimes). With another runtime it prints how to
      start it and exits with 2. Control: POST /__atrezzo/reset {"scenario":"x"}, POST /__atrezzo/reload,
      GET /__atrezzo/state, GET|DELETE /__atrezzo/misses. Anything outside the contract is recorded
      as a gap; --on-miss stub answers an empty 200 ([] or {}) with x-atrezzo-stub instead of 404.
      --scenarios <dir> and --fixtures <dir> resolve relative to the current working directory.
      --fixtures always overrides the fixtures directory; an external --scenarios <dir> without
      --fixtures auto-discovers bundle-local fixtures/, atrezzo/fixtures/, or a bundle-local
      atrezzo.config.json fixturesDir (bounded to the bundle, never walking unrelated ancestors);
      without overrides, the project config fixturesDir is preserved. Reset and reload keep using
      the same resolved fixtures directory.
      --static <dir> serves the built front end; a GET that asks for HTML (a browser navigation to a
      client-side route such as /copilot) and matches no file or endpoint gets <dir>/index.html (SPA
      fallback). fetch/JSON requests, unknown API paths, missing assets and writes keep the 404.
      --latency <ms> (default 0) delays every contract response, like a real backend (100-300 ms) would;
      an endpoint's \`latency:\` in the scenario wins over it. Static files, /__atrezzo/* and gaps answer
      immediately. The banner prints the effective latency.
  misses [--json] [--clear] [--dir .]
      Gaps seen by serve (routes the app requested that no scenario declares), with counts, state and
      what to do: import if the contract has the route, or the /atrezzo:gap skill.
  harvest <url> --scenario <file> [--storage <file.json|@->] [--until <css|text=…>] [--rounds 5] [--types <file.ts>] [--write]
          [--static <dir>] [--port <n>] [--host 127.0.0.1]
      Serves the scenario, opens <url> in Chromium, collects 404 gaps and retries, infers endpoints and
      entities (--types -> select= -> guess), reloads the mock and repeats until done. Without --write,
      prints the result and leaves a temporary copy; with --write, merges into <file>.
      --storage <file.json> (or @- from stdin) seeds localStorage/sessionStorage before the first
      navigation from { "local": {…}, "session": {…} }; \${…} is invalid (exit 3) and only keys are printed.
  record <url> --scenario <file> --endpoint <path> [--fixture <name>] [--header "Name: value"]… [--write]
      Captures a real GET response into atrezzo/fixtures/<name>.json (status, content-type and body only;
      request and response headers/credentials are never saved) for endpoint \`passthrough: { fixture, patch }\`.
      With --write, attaches \`passthrough: { fixture }\` to the endpoint in <file>.
  runtimes [--dir .]
      Lists the adapters, their score in this project, the reason and how to start each one.
  capabilities [--write|--check] [--dir .]
      Prints the table of what each runtime reproduces (scripts/lib/capabilities.mjs). --write writes it to
      <dir>/references/capabilities.md; --check exits 3 when that file is missing or stale.
  import [<openapi.yaml|json>] [--name api] [--base /api] [--format yaml|json] [--force]
      Infers a scenario from an OpenAPI spec (no argument: uses workspace.contract) and writes
      <scenariosDir>/<name>.yaml with a report: endpoints, envelopes, TODOs and ignored routes.
  verify <flow.yaml> [--url http://127.0.0.1:4010] [--driver http|playwright] [--header "Name: value"]… [--click-timeout <ms>] [--diagnose]
         [--strict-console] [--no-reset] [--no-dom] [--json]
      Runs the flow against the mock (or against the real app if the flow has no scenario) and compares.
      --strict-console fails a step on browser console.error (requires --driver playwright; without it, console.error is shown as WARNING).
      Uncaught page errors (pageerror) always fail the step with hypothesis page-error.
      --no-dom (or flow \`dom: false\`, http driver only) is for screens without a DOM (native apps):
      selector-only assertions are reported SKIP, never OK; \`data\` (HTTP/mock JSON) assertions still run.
      The summary says "UI not verified"; a run where every assertion was skipped exits 2.
      --header adds a header to every request (repeatable; it wins over the flow's headers). Use it for a
      session: the flow keeps only values safe to commit, and atrezzo reads no environment variable.
        --header "Cookie: $SESSION"   your shell fills in the value (visible in ps while verify runs)
        --header @-                   reads "Name: value" lines from stdin (nothing in ps or history):
                                      printf 'Cookie: %s\\n' "$SESSION" | atrezzo verify flow.yaml --header @-
      Cookie, Authorization and other secret-looking headers print as *** in the table, --json and errors.
      A flow's storage: block (local/session) seeds localStorage/sessionStorage before each step's visit
      (playwright driver; ignored with a warning under http). Only the keys are printed.
      Playwright driver: playwright or playwright-core; system Chromium or ATREZZO_CHROME=/path.
  doctor [--dir .] [--scenarios <dir>] [--fixtures <dir>] [--port <n>] [--host 127.0.0.1]
      What is installed, what is missing, and whether the config, scenarios and passthrough fixtures
      are valid. Reports the Node version against the supported range (>= 22; CI tests 22 and 24) and
      whether serve's port is free; a taken port names its holder (an atrezzo serve and its scenario,
      or another process with the lsof command to find it). --port makes a taken port an error
      (exit 3); the configured mock.port only warns. --scenarios and --fixtures resolve relative to the current working directory using
      the same precedence and bounded bundle discovery as serve, and report effective or missing paths.

Exit codes: 0 OK · 1 assertion failed · 2 not verifiable (missing tool or mock) · 3 invalid input`;

const BOOLEAN = new Set(['install', 'force', 'diagnose', 'strict-console', 'no-reset', 'no-dom', 'json', 'help', 'clear', 'write', 'strict', 'check']);
const REPEATABLE = new Set(['header']);

export function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { flags.help = true; continue; }
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s, 2);
    if (BOOLEAN.has(k)) { flags[k] = true; continue; }
    const v = inline ?? argv[++i];
    if (v === undefined || (inline === undefined && v.startsWith('--'))) throw new AtrezzoError(`Option --${k} needs a value`);
    if (REPEATABLE.has(k)) (flags[k] ??= []).push(v);
    else flags[k] = v;
  }
  return { cmd: pos.shift(), pos, flags };
}

const out = (s = '') => process.stdout.write(`${s}\n`);
// `atrezzo … | head` closes the pipe early: that is not an error.
process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(process.exitCode ?? 0); throw e; });

function printRanking(ranking, chosen = []) {
  for (const r of ranking) {
    const mark = chosen.includes(r.id) ? '→' : ' ';
    out(`  ${mark} ${r.id.padEnd(9)} ${r.score}/3  ${r.reason || '—'}`);
  }
}

function cmdInit({ flags }) {
  const dir = resolve(flags.dir ?? '.');
  const r = runInit(dir, {
    force: !!flags.force, install: !!flags.install, log: out,
    runtime: flags.runtime ?? 'auto', front: flags.front, backend: flags.backend, contract: flags.contract,
  });
  out(`Project: ${dir}`);
  out('Layout:');
  for (const n of r.wsNotes) out(`  ${n}`);
  if (r.detected.candidates.length) {
    for (const c of r.detected.candidates) out(`    ${c.path.padEnd(18)} front ${c.front} · backend ${c.backend} · ${c.role}${c.reasons.length ? ` (${c.reasons.join(', ')})` : ''}`);
  }
  if (r.workspace) out(`  workspace: ${Object.entries(r.workspace).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
  out(`  detected stack: ${r.info.stack}${r.info.dataLayer.length ? ` · data layer: ${r.info.dataLayer.join(', ')}` : ''}`);
  if (r.info.mocks.length) out(`  existing mocks: ${r.info.mocks.join(', ')}`);
  if (r.info.contracts.length) out(`  contracts: ${r.info.contracts.join(', ')}`);
  out(`  mock baseUrl: ${r.config.mock.baseUrl}${r.apiBase ? ` (${r.apiBase.source})` : ' (default: the front end declares no proxy or *_API_URL)'}`);
  out(`Runtime: ${r.runtime.ids.join(' + ')} — ${r.runtime.why}`);
  out('  scores (0 = no signals · 1 = possible · 2-3 = detected):');
  printRanking(r.runtime.ranking, r.runtime.ids);
  const alts = r.runtime.ranking.filter((x) => !r.runtime.ids.includes(x.id) && x.score >= 2);
  if (alts.length) out(`  alternatives with signals: ${alts.map((a) => a.id).join(', ')} → atrezzo init --force --runtime ${[...r.runtime.ids, alts[0].id].join(',')} to emit both`);
  else out('  change it with: atrezzo init --force --runtime <id>[,<id>]');
  for (const w of r.written) out(`  written: ${w}`);
  for (const s of r.skipped) out(`  unchanged: ${s}`);
  if (r.installed.length) out(`  installed: ${r.installed.join(', ')}`);
  else if (!flags.install) out('  dependencies: nothing installed (use --install for msw; serve does not need it)');
  if (r.workspace?.contract) out(`Next step: atrezzo import ${r.workspace.contract} (scenario from the contract), then atrezzo world.`);
  else out('Next step: create a scenario in atrezzo/scenarios/ (skill /atrezzo:scene) and run atrezzo world.');
  return EXIT.OK;
}

function writeEmitted(root, files) {
  for (const f of files) {
    const abs = resolve(root, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content);
    if (f.mode) chmodSync(abs, f.mode);
  }
}

/** ` · count 5 · retry 3000 ms · delay 0 ms`: the optional finite-stream keys, only when declared. */
const streamNotes = (s) => [
  s.count !== undefined ? ` · count ${s.count} then close` : '',
  s.retry !== undefined ? ` · retry ${s.retry} ms` : '',
  s.delay !== undefined ? ` · first event after ${s.delay} ms` : '',
].join('');

function cmdWorld({ pos, flags }) {
  if (!pos[0]) throw new AtrezzoError('Usage: atrezzo world <scenario.yaml>');
  const cfg = loadConfig(flags.dir ?? '.');
  const scenario = loadScenario(resolve(pos[0]), { fixturesDir: join(cfg._dir, cfg.fixturesDir) });
  const dataset = generateWorld(scenario);
  const problems = checkIntegrity(dataset);
  if (problems.length) throw new AtrezzoError('Referential integrity broken (atrezzo bug, please report it)', { exitCode: EXIT.FAIL, issues: problems });
  const ids = runtimeList(cfg);
  // Checked before anything is written: a failing --strict must not leave a half-written tree.
  const degraded = [];
  for (const rt of ids.filter((r) => r !== 'builtin')) {
    for (const d of degradations(scenario, rt)) degraded.push({ rt, ...d });
  }
  if (degraded.length && flags.strict) {
    for (const d of degraded) out(`Degraded in ${d.rt}: ${d.id} (${STATE_LABEL[d.state]})${d.note ? ` — ${d.note}` : ''}`);
    throw new AtrezzoError(`${degraded.length} capabilit${degraded.length === 1 ? 'y' : 'ies'} the scenario uses are not reproduced by ${[...new Set(degraded.map((d) => d.rt))].join(', ')}`, { exitCode: EXIT.INVALID, issues: degraded.map((d) => `${d.rt}: ${d.id} (${STATE_LABEL[d.state]})`) });
  }
  const outDir = resolve(flags.out ?? join(cfg._dir, cfg.generatedDir));
  const files = writeGenerated(dataset, outDir, { handlers: false });
  const emitCfg = { ...cfg, generatedDir: relative(cfg._dir, outDir) || '.' };
  const requests = ids.includes('wiremock') ? flowRequests(cfg._dir, join(cfg._dir, cfg.scenariosDir), resolve(pos[0])).requests : [];
  const emitted = emitRuntimes(ids, { dataset, scenario, config: emitCfg, dir: cfg._dir, requests });
  for (const e of emitted) writeEmitted(cfg._dir, e.files);
  out(`World "${scenario.name}" · seed ${scenario.seed} · now ${scenario.now} · hash ${dataset.hash}`);
  if (scenario.auth) out(`Auth user: ${scenario.auth.user.entity}#${scenario.auth.user.id}`);
  out('Entities:');
  for (const spec of scenario.world) {
    const extra = [];
    if (spec.distribution) extra.push(Object.entries(spec.distribution.counts).map(([k, v]) => `${k}=${v}`).join(' '));
    if (spec.refs.length) extra.push(`→ ${spec.refs.join(', ')}`);
    if (Object.keys(spec.nulls).length) extra.push(`nulls: ${Object.entries(spec.nulls).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    if (spec.empty) extra.push(`empty: ${Object.entries(spec.empty).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    out(`  ${spec.name.padEnd(12)} ${String(spec.count).padStart(5)}  ${extra.join(' · ')}`);
  }
  out('Endpoints covered:');
  for (const ep of scenario.endpoints) {
    if (ep.passthrough) {
      const bits = [`passthrough: ${ep.passthrough.fixture}`];
      const patchKeys = Object.keys(ep.passthrough.patch ?? {});
      if (patchKeys.length) bits.push(`patch: ${patchKeys.join(',')}`);
      if (ep.latency !== undefined) bits.push(`latency: ${ep.latency} ms`);
      out(`  GET ${ep.path}  ${bits.join(' · ')}`);
      continue;
    }
    const bits = [ep.entity];
    if (ep.filters.length) bits.push(`filters: ${ep.filters.join(',')}`);
    if (ep.worldFilters?.length) bits.push(`world-filters: ${ep.worldFilters.map((w) => `${w.field}→${w.from}`).join(',')}`);
    if (ep.userFilters?.length) bits.push(`user-filters: ${ep.userFilters.map((u) => `${u.field}=$user.${u.userField}`).join(',')}`);
    if (ep.pagination) bits.push(`pagination: ${ep.pagination.limit}/${ep.pagination.page ?? ep.pagination.offset}${ep.pagination.page ? ' (by page)' : ''}`);
    bits.push(`sort: ${ep.sort.map((s) => (s.dir === 'desc' ? '-' : '') + s.field).join(',')}`);
    if (ep.sorts) bits.push(`sorts: ${ep.sorts.by}${ep.sorts.order ? `/${ep.sorts.order}` : ''} (${ep.sorts.fields.join(',')})`);
    if (ep.envelope) bits.push(`envelope: ${Object.entries(ep.envelope).map(([k, v]) => `${k}→${v}`).join(',')}`);
    else if (ep.pick) bits.push(`envelope: ${ep.pick}`);
    if (ep.wrap) bits.push(`wrap: ${ep.wrap}`);
    if (ep.params) bits.push(`params: ${ep.params.map((x) => `:${x.name}→${x.field ?? 'any'}`).join(',')}`);
    if (ep.embed) bits.push(`embed: ${embedLabel(ep.embed)}`);
    if (ep.counts?.length) bits.push(`counts: ${ep.counts.map((c) => `${c.field}=${c.entity}.${c.on}`).join(',')}`);
    if (ep.pluck) bits.push(`pluck: ${ep.pluck}`);
    if (ep.error) bits.push(`error: ${ep.error.status}`);
    out(`  GET ${ep.path}${ep.detail ? ` (+ ${ep.path}/:id)` : ''}  ${bits.join(' · ')}`);
  }
  if (degraded.length) {
    for (const d of degraded) out(`Degraded in ${d.rt}: ${d.id} (${STATE_LABEL[d.state]})${d.note ? ` — ${d.note}` : ''}`);
  }
  for (const w of scenario.writes ?? []) {
    const bits = [];
    if (w.cases?.length) {
      bits.push(`${w.cases.length} ${w.cases.length === 1 ? 'case' : 'cases'}`);
      if (w.expect) bits.push(`fallback → ${w.expect.status}${w.expect.echo ? ' (echo)' : ''}`);
      else bits.push('no fallback → 422');
    } else {
      bits.push(`→ ${w.expect.status}${w.expect.echo ? ' (echo)' : ''}`);
    }
    if (w.mutate) {
      bits.push(`${w.mutate.action} ${w.mutate.entity}`);
      if (w.mutate.set) bits.push(`set: ${Object.keys(w.mutate.set).join(',')}`);
    }
    out(`  ${w.method} ${w.path}  ${bits.join(' · ')}`);
  }
  for (const r of scenario.rpc ?? []) {
    out(`  RPC ${r.fn}  → ${r.expect.status}${r.match ? ` · match: ${Object.keys(r.match).join(',')}` : ''}  (POST /rpc/${r.fn} · /rest/v1/rpc/${r.fn})`);
  }
  for (const s of scenario.streams ?? []) {
    out(`  SSE ${s.path}  (interval: ${s.interval} ms · ${s.events.length} ${s.events.length === 1 ? 'event' : 'events'}${s.loop ? ' · loop' : ''}${streamNotes(s)})`);
  }
  out('Written:');
  for (const f of Object.values(files)) out(`  ${relative(process.cwd(), f) || f}`);
  for (const e of emitted) {
    const shown = e.files.length > 8 ? e.files.filter((f) => !f.path.includes('/__files/')).slice(0, 8) : e.files;
    for (const f of shown) out(`  ${relative(process.cwd(), resolve(cfg._dir, f.path))}`);
    if (shown.length < e.files.length) out(`  … and ${e.files.length - shown.length} more files (${e.id})`);
  }
  for (const e of emitted) {
    out(`Runtime ${e.id}:`);
    out(`  start: ${e.start}`);
    for (const n of e.notes) out(`  note: ${n}`);
  }
  if (cfg._missing) out('(no atrezzo.config.json: msw runtime for 0.1 compatibility; run atrezzo init to choose one)');
  return EXIT.OK;
}

async function cmdServe({ flags }) {
  const cfg = loadConfig(flags.dir ?? '.');
  const ids = flags.runtime ? parseRuntimeList(flags.runtime) : runtimeList(cfg);
  if (!ids.some((id) => SERVABLE.includes(id))) {
    const name = flags.scenario ?? '<scenario>';
    out(`atrezzo serve serves the builtin and msw runtimes; the config uses ${ids.join(' + ')}.`);
    for (const id of ids) out(`  ${id}: ${getAdapter(id).meta.startHint.replaceAll('<scenario>', name).replaceAll('<project>', cfg._dir)}`);
    out('  (run atrezzo world <scenario.yaml> first to generate its files)');
    out('  to serve anyway with the built-in server: atrezzo serve --runtime builtin');
    return EXIT.UNVERIFIABLE;
  }
  if (flags.scenarios !== undefined && !String(flags.scenarios).trim()) throw new AtrezzoError('Option --scenarios needs a value');
  if (flags.fixtures !== undefined && !String(flags.fixtures).trim()) throw new AtrezzoError('Option --fixtures needs a value');
  const { scenariosDir, fixturesDir } = resolveEffectiveDirs({
    cfg,
    dir: cfg._dir,
    scenarios: flags.scenarios ?? null,
    fixtures: flags.fixtures ?? null,
  });
  if (flags.fixtures !== undefined) {
    if (!existsSync(fixturesDir)) throw new AtrezzoError(`Fixtures directory ${fixturesDir} does not exist`);
    if (!statSync(fixturesDir).isDirectory()) throw new AtrezzoError(`Fixtures path ${fixturesDir} is not a directory`);
  }
  const staticDir = flags.static ?? (cfg.mock.static ? join(cfg._dir, cfg.mock.static) : null);
  const port = Number(flags.port ?? cfg.mock.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new AtrezzoError(`invalid --port: ${flags.port}`);
  const latency = flags.latency === undefined ? 0 : /^\d+$/.test(String(flags.latency)) ? Number(flags.latency) : Number.NaN;
  if (!Number.isInteger(latency) || latency > MAX_LATENCY) throw new AtrezzoError(`invalid --latency: ${flags.latency} (milliseconds, an integer between 0 and ${MAX_LATENCY})`);
  const mock = createMockServer({
    scenariosDir, scenario: flags.scenario, staticDir: staticDir && resolve(staticDir),
    generatedDir: join(cfg._dir, cfg.generatedDir), fixturesDir,
    log: (s) => out(`  ${s}`), missesFile: missesFile(cfg), onMiss: flags['on-miss'] ?? 'log', latency,
  });
  let addr;
  const host = flags.host ?? '127.0.0.1';
  try { addr = await mock.listen(port, host); } catch (e) {
    // Same diagnosis as doctor: who holds the port (an atrezzo serve? which scenario?) and what to do.
    const why = ['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'].includes(e.code) ? await checkPort(port, host) : null;
    throw new AtrezzoError(why && why.level !== 'ok' ? `Cannot listen on ${host}:${port}: ${why.label}\n  ${why.detail}` : `Cannot listen on port ${port}: ${e.code ?? e.message}`, { exitCode: EXIT.UNVERIFIABLE });
  }
  const d = mock.state.dataset;
  out(`atrezzo serve · scenario "${d.scenario}" (seed ${d.seed}) · http://${addr.address}:${addr.port}`);
  for (const ep of d.endpoints) {
    const notes = [];
    if (ep.latency !== undefined && ep.latency !== latency) notes.push(`latency ${ep.latency} ms`);
    if (ep.error) notes.push(`declared error ${ep.error.status}`);
    if (ep.passthrough) notes.push(`passthrough ${ep.passthrough.fixture}`);
    out(`  GET ${ep.path}${notes.length ? `  (${notes.join(' · ')})` : ''}`);
  }
  for (const w of d.writes ?? []) {
    const notes = [];
    if (w.cases?.length) {
      notes.push(`${w.cases.length} ${w.cases.length === 1 ? 'case' : 'cases'}`);
      if (w.expect) notes.push(`fallback → ${w.expect.status}`);
      else notes.push('no fallback → 422');
    } else {
      notes.push(`→ ${w.expect.status}`);
    }
    if (w.mutate) notes.push(`${w.mutate.action} ${w.mutate.entity}${w.inferred ? `, inferred from GET ${w.inferred}` : ''}`);
    if (w.latency !== undefined) notes.push(`latency ${w.latency} ms`);
    out(`  ${w.method} ${w.path}  (${notes.join(' · ')})`);
  }
  for (const r of d.rpc ?? []) {
    out(`  RPC ${r.fn}  (→ ${r.expect.status}${r.match ? ` · match: ${Object.keys(r.match).join(', ')}` : ''} · POST /rpc/${r.fn} and /rest/v1/rpc/${r.fn})`);
  }
  for (const s of d.streams ?? []) {
    out(`  SSE ${s.path}  (interval ${s.interval} ms · ${s.events.length} ${s.events.length === 1 ? 'event' : 'events'}${s.loop ? ' · loop' : ''}${streamNotes(s)})`);
  }
  const errors = d.endpoints.filter((e) => e.error);
  if (errors.length) out(`  errors: ${errors.length} ${errors.length === 1 ? 'endpoint answers' : 'endpoints answer'} the error the scenario declares, whatever the world holds (${errors.map((e) => `${e.path} → ${e.error.status}`).join(', ')})`);
  const overrides = d.endpoints.filter((e) => e.latency !== undefined && e.latency !== latency).length;
  out(`  latency: ${latency} ms on contract responses${overrides ? ` (${overrides} ${overrides === 1 ? 'endpoint overrides' : 'endpoints override'} it in the scenario)` : ''}; static files and /__atrezzo/* answer immediately`);
  out('  POST /__atrezzo/reset  ·  POST /__atrezzo/reload  ·  GET /__atrezzo/state  ·  GET|DELETE /__atrezzo/misses');
  if (staticDir) out(`  static: ${resolve(staticDir)}`);
  out(`  gaps: ${relative(process.cwd(), missesFile(cfg)) || missesFile(cfg)} (--on-miss ${flags['on-miss'] ?? 'log'})`);
  const stop = () => mock.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return new Promise(() => {}); // run until killed
}

// --header @- takes the header lines from stdin, so the value never sits in argv (ps) or history.
function parseCliHeaders(flags) {
  const items = (flags.header ?? []).flatMap((h) => (h === '@-' ? headerLines(readFileSync(0, 'utf8')) : [h]));
  if (flags.header?.includes('@-') && !items.length) throw new AtrezzoError('--header @-: stdin had no "Name: value" line');
  return parseHeaderArgs(items);
}

async function cmdVerify({ pos, flags }) {
  if (!pos[0]) throw new AtrezzoError('Usage: atrezzo verify <flow.yaml> [--driver http|playwright]');
  const cfg = loadConfig(flags.dir ?? '.');
  const flow = loadFlow(resolve(pos[0]));
  const driver = flags.driver ?? cfg.verify.driver;
  if (!['http', 'playwright'].includes(driver)) throw new AtrezzoError(`--driver must be http or playwright (got "${driver}")`);
  if (flags['strict-console'] && driver !== 'playwright') throw new AtrezzoError('--strict-console requires --driver playwright (the http driver has no browser console)');
  const url = flags.url ?? flow.baseUrl ?? cfg.mock.baseUrl;
  const headers = parseCliHeaders(flags);
  let clickTimeout;
  if (flags['click-timeout'] !== undefined) {
    const n = Number(flags['click-timeout']);
    if (!Number.isInteger(n) || n <= 0) throw new AtrezzoError('--click-timeout must be a positive integer (milliseconds)');
    clickTimeout = n;
  }
  if ((flags['no-dom'] || flow.dom === false) && driver !== 'http') throw new AtrezzoError('--no-dom (or flow dom: false) requires --driver http: a browser run must check the DOM');
  const result = await runVerify(flow, { url, driver, headers, clickTimeout, diagnose: !!flags.diagnose, strictConsole: !!flags['strict-console'], reset: !flags['no-reset'], skipDom: !!flags['no-dom'], cwd: cfg._dir });
  out(flags.json ? JSON.stringify(result, null, 2) : formatReport(result));
  return result.exitCode;
}


function cmdCapabilities({ flags }) {
  const outDir = resolve(flags.dir ?? '.');
  const target = join(outDir, 'references', 'capabilities.md');
  const body = renderCapabilities();
  if (flags.write) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
    out(`Wrote ${relative(process.cwd(), target) || target}`);
    return EXIT.OK;
  }
  if (flags.check) {
    if (!existsSync(target)) throw new AtrezzoError(`${relative(process.cwd(), target)} does not exist`, { exitCode: EXIT.INVALID, issues: ['run: atrezzo capabilities --write'] });
    const onDisk = readFileSync(target, 'utf8');
    if (onDisk !== body) throw new AtrezzoError(`${relative(process.cwd(), target)} is stale`, { exitCode: EXIT.INVALID, issues: ['run: atrezzo capabilities --write'] });
    out('references/capabilities.md matches scripts/lib/capabilities.mjs');
    return EXIT.OK;
  }
  out(body);
  return EXIT.OK;
}

function cmdRuntimes({ flags }) {
  const dir = resolve(flags.dir ?? '.');
  let cfg = null;
  try { cfg = loadConfig(dir); } catch { /* invalid config: still list */ }
  let ws = cfg && !cfg._missing ? cfg.workspace ?? {} : null;
  let wsNote = ws ? 'workspace from atrezzo.config.json' : '';
  if (!ws) {
    const d = detectWorkspace(dir);
    ws = d.ambiguous ? {} : { front: d.front ?? undefined, backend: d.backend ?? undefined };
    wsNote = d.ambiguous ? `ambiguous workspace (${d.ambiguous}): only the root is inspected` : d.notes[0];
  }
  const ctx = projectContext(dir, ws);
  const configured = cfg && !cfg._missing ? runtimeList(cfg) : [];
  out(`atrezzo runtimes · ${dir}`);
  out(`  ${wsNote}${configured.length ? ` · configured: ${configured.join(' + ')}` : ' · no config (atrezzo init)'}`);
  for (const r of rankRuntimes(ctx)) {
    const state = r.score >= 2 ? 'detected' : r.score === 1 ? 'possible' : 'no signals';
    out(`  ${configured.includes(r.id) ? '→' : ' '} ${r.id.padEnd(9)} ${r.score}/3 ${state.padEnd(11)} ${r.label}`);
    out(`      why: ${r.reason || '—'}`);
    out(`      start: ${r.startHint}`);
  }
  return EXIT.OK;
}

function cmdImport({ pos, flags }) {
  const cfg = loadConfig(flags.dir ?? '.');
  const spec = pos[0] ? resolve(pos[0]) : cfg.workspace?.contract ? join(cfg._dir, cfg.workspace.contract) : null;
  if (!spec) throw new AtrezzoError('Usage: atrezzo import <openapi.yaml|json> [--name api] [--base /api] (or set workspace.contract with atrezzo init --contract)');
  const r = runImport(spec, {
    name: flags.name ?? 'api', base: flags.base, format: flags.format ?? 'yaml', force: !!flags.force,
    outDir: join(cfg._dir, cfg.scenariosDir), apiPrefix: cfg.mock.apiPrefix ?? null,
  });
  out(formatImportReport(r.result, r.written));
  if (r.written.valid) out(`Next step: atrezzo world ${r.written.path}`);
  return r.written.valid ? EXIT.OK : EXIT.INVALID;
}

function cmdMisses({ flags }) {
  const cfg = loadConfig(flags.dir ?? '.');
  const store = createMissStore(missesFile(cfg));
  if (flags.clear) {
    const n = store.list().length;
    store.clear();
    out(flags.json ? JSON.stringify({ misses: [], unresolved: 0, cleared: n }) : `${n} ${n === 1 ? 'gap' : 'gaps'} cleared (${relative(process.cwd(), store.file) || store.file}).`);
    return EXIT.OK;
  }
  const list = store.list();
  if (flags.json) {
    out(JSON.stringify({ misses: list, unresolved: list.filter((m) => !m.resolved).length }, null, 2));
    return EXIT.OK;
  }
  let spec = null;
  const contract = cfg.workspace?.contract ?? null;
  const notes = [];
  if (contract) {
    try { spec = loadSpec(join(cfg._dir, contract)); } catch (e) { notes.push(`contract ${contract} unreadable: ${e.message.split('\n')[0]}`); }
  }
  const scenarios = [];
  const sdir = join(cfg._dir, cfg.scenariosDir);
  if (existsSync(sdir)) {
    for (const f of readdirSync(sdir).filter((x) => /\.(ya?ml|json)$/.test(x)).sort()) {
      try { scenarios.push(loadScenario(join(sdir, f), { checkFixtures: false })); } catch { /* doctor reports invalid scenarios */ }
    }
  }
  const hints = new Map(list.filter((m) => !m.resolved).map((m) => [m, hintFor(m, { spec, contract, scenarios })]));
  out(`atrezzo misses · ${relative(process.cwd(), store.file) || store.file}${contract ? ` · contract: ${contract}` : ' · no workspace.contract'}`);
  out(formatMisses(list, hints));
  for (const n of notes) out(`  warning: ${n}`);
  if (hints.size) out('Details per gap (query, referer, accept): atrezzo misses --json · clear: atrezzo misses --clear');
  return EXIT.OK;
}

async function cmdDoctor({ flags }) {
  if (flags.scenarios !== undefined && !String(flags.scenarios).trim()) throw new AtrezzoError('Option --scenarios needs a value');
  if (flags.fixtures !== undefined && !String(flags.fixtures).trim()) throw new AtrezzoError('Option --fixtures needs a value');
  const dir = resolve(flags.dir ?? '.');
  const r = doctor(dir, {
    scenariosDir: flags.scenarios ?? null,
    fixturesDir: flags.fixtures ?? null,
  });
  // The port serve would use: --port is a request (blocking when taken), the config's port a warning.
  let cfg = null;
  try { cfg = loadConfig(dir); } catch { /* doctor already reported the invalid config */ }
  const port = flags.port !== undefined ? Number(flags.port) : Number(cfg?.mock?.port ?? 4010);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new AtrezzoError(`invalid --port: ${flags.port}`);
  const pc = await checkPort(port, flags.host ?? '127.0.0.1');
  r.checks.push({ level: pc.level === 'error' && flags.port === undefined ? 'warn' : pc.level, label: pc.label, detail: pc.detail });
  r.ok = !r.checks.some((c) => c.level === 'error');
  const icon = { ok: 'OK   ', warn: 'WARN ', error: 'ERROR', info: '·    ' };
  out(`atrezzo doctor · ${dir}`);
  for (const c of r.checks) out(`  ${icon[c.level]} ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
  out(r.ok ? 'Everything essential is in order.' : 'There are blocking errors; fix them above.');
  return r.ok ? EXIT.OK : EXIT.INVALID;
}

async function cmdHarvest({ pos, flags }) {
  if (!pos[0] || !flags.scenario) {
    throw new AtrezzoError('Usage: atrezzo harvest <url> --scenario <file> [--storage <file.json|@->] [--until <css|text=…>] [--rounds 5] [--types <file.ts>] [--write]');
  }
  const cfg = loadConfig(flags.dir ?? '.');
  const rounds = flags.rounds === undefined ? 5 : /^\d+$/.test(String(flags.rounds)) ? Number(flags.rounds) : Number.NaN;
  if (!Number.isInteger(rounds) || rounds < 1) throw new AtrezzoError(`invalid --rounds: ${flags.rounds} (integer >= 1)`);
  const port = flags.port === undefined ? 0 : /^\d+$/.test(String(flags.port)) ? Number(flags.port) : Number.NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new AtrezzoError(`invalid --port: ${flags.port}`);
  let storage = null;
  let storageFile = null;
  if (flags.storage === '@-') {
    const text = readFileSync(0, 'utf8');
    if (!text.trim()) throw new AtrezzoError('--storage @-: stdin was empty');
    storage = parseStorageJson(text, '--storage @-');
  } else if (flags.storage !== undefined) {
    storageFile = flags.storage;
  }
  const staticDir = flags.static ?? (cfg.mock.static ? join(cfg._dir, cfg.mock.static) : null);
  const result = await runHarvest({
    url: pos[0],
    scenarioFile: flags.scenario,
    until: flags.until ?? null,
    rounds,
    typesFile: flags.types ?? null,
    write: !!flags.write,
    port,
    host: flags.host ?? '127.0.0.1',
    staticDir,
    storageFile,
    storage,
    cwd: cfg._dir,
  });
  out(formatHarvestReport(result));
  return EXIT.OK;
}

async function cmdRecord({ pos, flags }) {
  if (!pos[0] || !flags.scenario || !flags.endpoint) {
    throw new AtrezzoError('Usage: atrezzo record <url> --scenario <file> --endpoint <path> [--fixture <name>] [--header "Name: value"]… [--write]');
  }
  const cfg = loadConfig(flags.dir ?? '.');
  const headers = parseCliHeaders(flags);
  const result = await recordEndpoint({
    url: pos[0],
    scenarioFile: flags.scenario,
    endpointPath: flags.endpoint,
    fixtureName: flags.fixture ?? flags.name ?? null,
    headers,
    write: !!flags.write,
    fixturesDir: join(cfg._dir, cfg.fixturesDir),
    cwd: cfg._dir,
  });
  out(formatRecordReport(result));
  return EXIT.OK;
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (!args.cmd || args.flags.help || args.cmd === 'help') { out(HELP); return EXIT.OK; }
  const cmds = { init: cmdInit, world: cmdWorld, serve: cmdServe, verify: cmdVerify, doctor: cmdDoctor, runtimes: cmdRuntimes, capabilities: cmdCapabilities, import: cmdImport, misses: cmdMisses, harvest: cmdHarvest, record: cmdRecord };
  const fn = cmds[args.cmd];
  if (!fn) throw new AtrezzoError(`Unknown command "${args.cmd}". Commands: ${Object.keys(cmds).join(', ')}`);
  return fn(args);
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => {
    if (e instanceof AtrezzoError) { process.stderr.write(`atrezzo: ${e.message}\n`); process.exitCode = e.exitCode; }
    else { process.stderr.write(`atrezzo: unexpected error: ${e.stack}\n`); process.exitCode = 70; }
  },
);

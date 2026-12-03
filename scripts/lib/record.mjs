// `atrezzo record`: capture a real HTTP response (retaining safe response
// headers and omitting credentials/unsupported headers) into
// `<fixturesDir>/<name>.json` for passthrough-and-patch endpoints.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { AtrezzoError, EXIT } from './errors.mjs';
import { parseYaml, YamlError } from './yaml.mjs';
import { emitYaml } from './yaml-emit.mjs';
import { childScenarioDoc, effectiveScenarioDoc, normalizeScenario } from './scenario.mjs';
import { normalizeFixtureName, resolveFixturesDir, fixtureFilePath } from './passthrough.mjs';
import { formatHeaders, isSecretHeader, isValidResponseHeaderValue, redact } from './headers.mjs';
import { safeSearch } from './misses.mjs';
import { slug } from './runtimes/common.mjs';

const JSON_CT = /\bjson\b|\+json/i;
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

// Allowlist of standard, non-identifying headers. `location` (redirect URLs with tokens),
// `content-disposition` (file names, PII) and arbitrary `x-*` headers (tokens, PII) are
// deliberately NOT persisted.
const SAFE_RESPONSE_HEADERS = new Set([
  'etag',
  'last-modified',
  'cache-control',
  'expires',
  'vary',
  'content-language',
  'retry-after',
]);

const FORBIDDEN_RESPONSE_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
  'host',
  'date',
]);

function iterResponseHeaders(rawHeaders) {
  if (!rawHeaders) return [];
  if (typeof rawHeaders.entries === 'function') return rawHeaders.entries();
  if (typeof rawHeaders[Symbol.iterator] === 'function') return rawHeaders;
  if (typeof rawHeaders.forEach === 'function') {
    const pairs = [];
    rawHeaders.forEach((value, name) => pairs.push([name, value]));
    return pairs;
  }
  if (typeof rawHeaders.keys === 'function' && typeof rawHeaders.get === 'function') {
    const pairs = [];
    for (const name of rawHeaders.keys()) pairs.push([name, rawHeaders.get(name)]);
    return pairs;
  }
  return [];
}

/**
 * Partition upstream response headers into safe headers to persist (lowercased
 * names with preserved values) and a sorted lowercase list of omitted header
 * names (never values). `content-type` is handled separately as `contentType`.
 */
function captureResponseHeaders(rawHeaders) {
  const savedMap = new Map();
  const omitted = new Set();

  for (const [rawName, rawValue] of iterResponseHeaders(rawHeaders)) {
    const name = String(rawName).toLowerCase();
    if (!name || name === 'content-type') continue;
    if (
      FORBIDDEN_RESPONSE_HEADERS.has(name)
      || isSecretHeader(name)
      || !HEADER_TOKEN.test(name)
      || !SAFE_RESPONSE_HEADERS.has(name)
    ) {
      savedMap.delete(name);
      omitted.add(name);
      continue;
    }
    if (rawValue === undefined || rawValue === null) {
      savedMap.delete(name);
      omitted.add(name);
      continue;
    }
    const text = String(rawValue);
    if (!isValidResponseHeaderValue(text)) {
      savedMap.delete(name);
      omitted.add(name);
      continue;
    }
    savedMap.set(name, text.trim());
  }

  const saved = [...savedMap.keys()].sort();
  const headers = Object.fromEntries(saved.map((name) => [name, savedMap.get(name)]));
  return {
    headers,
    saved,
    omitted: [...omitted].sort(),
  };
}

function readScenarioDoc(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw new AtrezzoError(`Cannot read scenario ${file}: ${e.code === 'ENOENT' ? 'file does not exist' : e.message}`);
  }
  if (/\.json$/i.test(file)) {
    try { return { doc: JSON.parse(text), isJson: true }; } catch (e) { throw new AtrezzoError(`${file}: invalid JSON: ${e.message}`); }
  }
  try { return { doc: parseYaml(text, file), isJson: false }; } catch (e) {
    if (e instanceof YamlError) throw new AtrezzoError(e.message);
    throw e;
  }
}

/** Mask credentials in a URL for logs/errors (userinfo and secret-looking query params). */
export function safeUrl(rawUrl) {
  const u = new URL(rawUrl);
  const auth = u.username || u.password ? '***@' : '';
  const search = safeSearch(u.searchParams);
  return `${u.protocol}//${auth}${u.host}${u.pathname}${search}`;
}

export function defaultFixtureName(endpointPath) {
  return slug(endpointPath);
}

/**
 * Capture a real response from `url` and save `{ status, contentType, hasBody, body, headers? }`
 * (retaining safe response headers and omitting credentials/unsupported headers)
 * to `atrezzo/fixtures/<name>.json`.
 */
export async function recordEndpoint({
  url,
  scenarioFile,
  endpointPath,
  fixtureName = null,
  headers = {},
  write = false,
  fixturesDir = null,
  cwd = process.cwd(),
  fetchImpl = fetch,
}) {
  if (!url) throw new AtrezzoError('Usage: atrezzo record <url> --scenario <file> --endpoint <path>');
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new AtrezzoError(`Invalid URL "${url}"`);
  }
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new AtrezzoError(`Unsupported URL protocol "${parsedUrl.protocol}" (use http:// or https://)`);
  }

  if (!scenarioFile) throw new AtrezzoError('--scenario <file> is required');
  if (!endpointPath || typeof endpointPath !== 'string' || !endpointPath.startsWith('/')) {
    throw new AtrezzoError('--endpoint <path> is required and must start with "/"');
  }
  if (/[?#\s]/.test(endpointPath)) {
    throw new AtrezzoError(`Invalid --endpoint "${endpointPath}": must not contain whitespace, query or fragment`);
  }
  const cleanEndpoint = endpointPath.replace(/\/+$/, '') || '/';

  const absScenario = resolve(cwd, scenarioFile);
  const { doc, isJson } = readScenarioDoc(absScenario);
  // A child scenario (`extends`) is read as its effective document, so inherited endpoints (and their
  // passthrough.fixture) count; --write puts back only the child's own delta (see childScenarioDoc).
  const effective = JSON.parse(JSON.stringify(effectiveScenarioDoc(doc, absScenario)));
  const scenario = normalizeScenario(JSON.parse(JSON.stringify(effective)), absScenario);

  const rawEndpoints = Array.isArray(effective.endpoints) ? effective.endpoints : [];
  const matchedRaw = rawEndpoints.find((ep) => {
    if (typeof ep?.path !== 'string') return false;
    return (ep.path.replace(/\/+$/, '') || '/') === cleanEndpoint;
  });

  if (!matchedRaw && !write) {
    const known = scenario.endpoints.map((e) => e.path).join(', ') || 'none';
    throw new AtrezzoError(
      `endpoint "${cleanEndpoint}" is not declared in ${scenarioFile} (declared: ${known}); add it or pass --write`,
    );
  }

  let resolvedName;
  if (fixtureName !== null && fixtureName !== undefined) {
    resolvedName = normalizeFixtureName(fixtureName);
    if (!resolvedName) throw new AtrezzoError(`Invalid --fixture name ${JSON.stringify(fixtureName)}`);
  } else if (matchedRaw?.passthrough?.fixture) {
    resolvedName = normalizeFixtureName(matchedRaw.passthrough.fixture);
    if (!resolvedName) throw new AtrezzoError(`Invalid passthrough.fixture ${JSON.stringify(matchedRaw.passthrough.fixture)} in ${scenarioFile}`);
  } else {
    resolvedName = defaultFixtureName(cleanEndpoint);
  }

  const targetFixturesDir = resolveFixturesDir(absScenario, fixturesDir);
  const outFile = fixtureFilePath(targetFixturesDir, resolvedName);

  const reqInit = Object.keys(headers).length ? { method: 'GET', headers } : { method: 'GET' };
  let res;
  try {
    res = await fetchImpl(parsedUrl.toString(), reqInit);
  } catch (e) {
    throw new AtrezzoError(
      redact(`Failed to record ${safeUrl(parsedUrl.toString())}: ${e.cause?.code ?? e.message}`, headers),
      { exitCode: EXIT.UNVERIFIABLE },
    );
  }

  const status = res.status;
  const rawCt = res.headers?.get?.('content-type') ?? null;
  const rawText = await res.text();
  const hasBody = rawText !== '';

  let body;
  if (!hasBody) {
    body = null;
  } else if (rawCt && JSON_CT.test(rawCt)) {
    try {
      body = JSON.parse(rawText);
    } catch (e) {
      throw new AtrezzoError(
        `Response from ${safeUrl(parsedUrl.toString())} declared content-type "${rawCt}" but returned invalid JSON: ${e.message}`,
        { exitCode: EXIT.INVALID },
      );
    }
  } else if (!rawCt) {
    try { body = JSON.parse(rawText); } catch { body = rawText; }
  } else {
    body = rawText;
  }

  const {
    headers: responseHeaders,
    saved: savedResponseHeaders,
    omitted: omittedResponseHeaders,
  } = captureResponseHeaders(res.headers);
  const contentType = rawCt ?? (typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8');
  // Persist status, contentType, hasBody, body, and safe response headers only;
  // request headers, credentials, and unsupported/transport response headers are omitted.
  const fixturePayload = { status, contentType, hasBody, body };
  if (savedResponseHeaders.length) fixturePayload.headers = responseHeaders;

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(fixturePayload, null, 2)}\n`);

  let updatedScenario = null;
  if (write) {
    if (matchedRaw) {
      matchedRaw.passthrough = {
        ...(matchedRaw.passthrough && typeof matchedRaw.passthrough === 'object' ? matchedRaw.passthrough : {}),
        fixture: resolvedName,
      };
    } else {
      if (!Array.isArray(effective.endpoints)) effective.endpoints = [];
      effective.endpoints.push({ path: cleanEndpoint, passthrough: { fixture: resolvedName } });
    }
    normalizeScenario(JSON.parse(JSON.stringify(effective)), absScenario);
    const outDoc = childScenarioDoc(doc, effective, absScenario);
    const outText = isJson ? `${JSON.stringify(outDoc, null, 2)}\n` : emitYaml(outDoc);
    writeFileSync(absScenario, outText);
    updatedScenario = relative(cwd, absScenario) || absScenario;
  }

  return {
    url: safeUrl(parsedUrl.toString()),
    endpoint: cleanEndpoint,
    fixture: resolvedName,
    file: outFile,
    relativeFile: relative(cwd, outFile) || outFile,
    status,
    contentType,
    bytes: Buffer.byteLength(rawText, 'utf8'),
    headers,
    savedResponseHeaders,
    omittedResponseHeaders,
    scenario: scenario.name,
    updatedScenario,
    hasPassthrough: Boolean(matchedRaw?.passthrough || write),
  };
}

export function formatRecordReport(res) {
  const lines = [
    `atrezzo record · ${res.url} → ${res.relativeFile}`,
  ];
  if (res.headers && Object.keys(res.headers).length) {
    lines.push(`  request headers (not saved): ${formatHeaders(res.headers)}`);
  }
  lines.push(`  captured: HTTP ${res.status} · ${res.contentType} · ${res.bytes} bytes`);
  if (res.savedResponseHeaders?.length) {
    lines.push(`  response headers saved: ${res.savedResponseHeaders.join(', ')}`);
  }
  if (res.omittedResponseHeaders?.length) {
    lines.push(`  response headers omitted (not saved): ${res.omittedResponseHeaders.join(', ')}`);
  }
  if (res.updatedScenario) {
    lines.push(`  updated: ${res.updatedScenario} (${res.endpoint} → passthrough.fixture "${res.fixture}")`);
  } else if (!res.hasPassthrough) {
    lines.push(`  next: add to ${res.endpoint} in the scenario (or re-run with --write):`);
    lines.push(`    passthrough: { fixture: ${res.fixture} }`);
  }
  return lines.join('\n');
}

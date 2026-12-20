import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createCrimeWatchServer } from '../src/server.mjs';

const expectedTools = [
  'compare_cities_risk',
  'find_matching_corridors',
  'list_covered_cities',
  'score_location_risk',
  'verify_risk_attestation',
];
const coordinates = { lat: 43.6534, lng: -79.3841, city_id: 'toronto' };

async function connect(t, options) {
  const server = createCrimeWatchServer(options);
  const client = new Client({ name: 'crimewatch-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(() => client.close());
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function reply(fields) {
  return Response.json({ jsonrpc: '2.0', id: 1, ...fields });
}

test('registry and bundle metadata match the npm package', () => {
  const serverManifest = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
  const bundleManifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(serverManifest.name, pkg.mcpName);
  assert.equal(serverManifest.version, pkg.version);
  assert.equal(serverManifest.packages[0].identifier, pkg.name);
  assert.equal(serverManifest.packages[0].version, pkg.version);
  assert.equal(bundleManifest.version, pkg.version);
  assert.ok(serverManifest.description.length <= 100);
});

test('lists all five tools and rejects invalid inputs before contacting CrimeWatch', async (t) => {
  const fetchImpl = t.mock.fn();
  const client = await connect(t, { fetchImpl });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), expectedTools);
  assert.ok(tools.every(({ annotations }) => annotations.readOnlyHint));
  assert.ok(tools.every(({ inputSchema }) => inputSchema?.type === 'object'));

  const invalidCalls = [
    { name: 'score_location_risk', arguments: { lat: 91, lng: 0 } },
    { name: 'score_location_risk', arguments: { lat: 43.65 } },
    { name: 'score_location_risk', arguments: { lat: 43.65, lng: -79.38, address: 'Toronto, ON' } },
    { name: 'score_location_risk', arguments: { address: 'Toronto, ON', as_of: '2026-13' } },
    { name: 'find_matching_corridors', arguments: { city_id: 'toronto', anchor_lat: 43.65 } },
    { name: 'verify_risk_attestation', arguments: { token: 'too-short' } },
  ];

  for (const call of invalidCalls) {
    const result = await client.callTool(call);
    assert.equal(result.isError, true, `Expected error for ${call.name}`);
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test('forwards validated inputs and optional credentials to the fixed hosted endpoint', async (t) => {
  const data = { risk_score_0_100: 82, city_percentile_safer_pct: 18, confidence_grade: 'B' };
  const fetchImpl = t.mock.fn(async () => reply({ result: { structuredContent: data } }));
  const client = await connect(t, { fetchImpl, apiKey: ' example-key ' });
  const result = await client.callTool({ name: 'score_location_risk', arguments: coordinates });
  assert.equal(fetchImpl.mock.callCount(), 1);
  const [url, request] = fetchImpl.mock.calls[0].arguments;
  assert.equal(url, 'https://crimewatches.com/api/mcp');
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  assert.equal(request.headers['X-API-Key'], 'example-key');
  assert.deepEqual(JSON.parse(request.body), {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'score_location_risk', arguments: coordinates },
  });
  assert.deepEqual(result.structuredContent, data);
  assert.deepEqual(JSON.parse(result.content[0].text), data);
});

test('forwards address scoring, corridor discovery, and attestation verification', async (t) => {
  const responses = [
    reply({ result: { structuredContent: { risk_score_0_100: 41, attestation: { token: 'eyJ.eyJ.sig' } } } }),
    reply({ result: { structuredContent: { city_id: 'toronto', matches: [{ rank: 1 }] } } }),
    reply({ result: { structuredContent: { valid: true, zero_demographic_proxy: true } } }),
  ];
  const fetchImpl = t.mock.fn(async () => responses.shift());
  const client = await connect(t, { fetchImpl, apiKey: 'cw_live_test' });

  const scored = await client.callTool({
    name: 'score_location_risk',
    arguments: { address: '80 Front St E, Toronto, ON', occupancy_type: 'retail_day', as_of: '2026-09', attest: true },
  });
  assert.equal(scored.structuredContent?.risk_score_0_100, 41);

  const corridors = await client.callTool({
    name: 'find_matching_corridors',
    arguments: { city_id: 'toronto', profile_preset: 'night_walker', limit: 3 },
  });
  assert.equal(corridors.structuredContent?.matches?.[0]?.rank, 1);

  const verified = await client.callTool({
    name: 'verify_risk_attestation',
    arguments: { token: 'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl' },
  });
  assert.equal(verified.structuredContent?.valid, true);
  assert.equal(fetchImpl.mock.callCount(), 3);
});

test('bounds response data and maps upstream errors without leaking upstream text', async (t) => {
  const responses = [
    reply({ error: { code: -32001, message: 'internal auth details' } }),
    reply({ error: { code: -32029, message: 'internal quota details' } }),
    new Response('internal limit details', { status: 429 }),
    new Response('internal gateway details', { status: 502 }),
    reply({ result: { structuredContent: { text: 'x'.repeat(1024 * 1024) } } }),
    reply({ id: 2, result: { structuredContent: { returned: 1 } } }),
  ];
  const fetchImpl = t.mock.fn(async (_url, { headers }) => {
    assert.equal(headers['X-API-Key'], undefined);
    return responses.shift();
  });
  const client = await connect(t, { fetchImpl });

  for (const pattern of [
    /API key required/,
    /anonymous sandbox daily limit/,
    /rate limit/,
    /HTTP 502/,
    /unusable response/,
    /unusable response/,
  ]) {
    const result = await client.callTool({ name: 'list_covered_cities', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, pattern);
    assert.doesNotMatch(result.content[0].text, /internal/);
  }
});

test('maps authenticated quota and auth errors without leaking upstream text', async (t) => {
  const responses = [
    reply({ error: { code: -32001, message: 'internal key mismatch' } }),
    reply({ error: { code: -32029, message: 'internal credit ledger' } }),
  ];
  const fetchImpl = t.mock.fn(async () => responses.shift());
  const client = await connect(t, { fetchImpl, apiKey: 'cw_live_key' });

  for (const pattern of [/authentication failed/, /monthly API quota and credit balance/]) {
    const result = await client.callTool({ name: 'list_covered_cities', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, pattern);
    assert.doesNotMatch(result.content[0].text, /internal/);
  }
});

test('the executable interoperates over stdio with the 2026-07-28 protocol', { timeout: 10_000 }, async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/cli.mjs', import.meta.url))],
  });
  const client = new Client({ name: 'crimewatch-test', version: '1.0.0' }, {
    versionNegotiation: { mode: { pin: '2026-07-28' } },
  });
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
  assert.equal(client.getServerVersion()?.name, 'crimewatch-mcp');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), expectedTools);
});

test('all five tools return live data through stdio', {
  skip: process.env.CRIMEWATCH_LIVE_SMOKE !== '1',
  timeout: 60_000,
}, async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/cli.mjs', import.meta.url))],
  });
  const client = new Client({ name: 'crimewatch-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);

  const cities = await client.callTool({
    name: 'list_covered_cities', arguments: { country_code: 'CA', query: 'toronto', limit: 1 },
  });
  assert.equal(cities.structuredContent?.cities?.[0]?.city_id, 'toronto', cities.content[0].text);

  const score = await client.callTool({ name: 'score_location_risk', arguments: coordinates });
  const risk = score.structuredContent;
  assert.equal(risk?.provenance?.score_methodology, 'h3-harm-smoothed-v3', score.content[0].text);
  assert.ok(Number.isFinite(risk.severity_ratio));
  assert.equal(risk.scoring_scope.baseline_scope.harm_weight_version, 'iccs-harm-v1');
  assert.ok(risk.city_cells_compared > 0);
  assert.ok(risk.risk_score_0_100 >= 1 && risk.risk_score_0_100 <= 99);

  const comparison = await client.callTool({
    name: 'compare_cities_risk', arguments: { city_a: 'toronto', city_b: 'us-ny-new-york' },
  });
  assert.equal(comparison.structuredContent?.city_b?.city_id, 'us-ny-new-york', comparison.content[0].text);

  const corridors = await client.callTool({
    name: 'find_matching_corridors', arguments: { city_id: 'toronto', profile_preset: 'family_quiet', limit: 3 },
  });
  assert.equal(corridors.structuredContent?.city_id, 'toronto', corridors.content[0].text);
  assert.ok(Array.isArray(corridors.structuredContent?.matches) && corridors.structuredContent.matches.length > 0);

  const sampleResp = await fetch('https://crimewatches.com/api/v1/risk/sample-attestation');
  assert.equal(sampleResp.ok, true);
  const sample = await sampleResp.json();
  const sampleToken = sample?.attestation?.token;
  assert.equal(typeof sampleToken, 'string');

  const verified = await client.callTool({
    name: 'verify_risk_attestation', arguments: { token: sampleToken },
  });
  assert.equal(verified.structuredContent?.valid, true, verified.content[0].text);
});

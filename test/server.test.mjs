import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createCrimeWatchServer } from '../src/server.mjs';

const expectedTools = ['compare_cities_risk', 'list_covered_cities', 'score_location_risk'];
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

test('registry metadata matches the npm package', () => {
  const manifest = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.name, pkg.mcpName);
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.packages[0].identifier, pkg.name);
  assert.equal(manifest.packages[0].version, pkg.version);
});

test('lists tools and rejects invalid inputs before contacting CrimeWatch', async (t) => {
  const fetchImpl = t.mock.fn();
  const client = await connect(t, { fetchImpl });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), expectedTools);
  assert.ok(tools.every(({ annotations }) => annotations.readOnlyHint));
  const result = await client.callTool({ name: 'score_location_risk', arguments: { lat: 91, lng: 0 } });
  assert.equal(result.isError, true);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test('forwards validated inputs and optional credentials to the fixed hosted endpoint', async (t) => {
  const data = { risk_score_0_100: 82, city_percentile_safer_pct: 18, confidence_grade: 'B' };
  const fetchImpl = t.mock.fn(async () => reply({ result: { structuredContent: data } }));
  const client = await connect(t, { fetchImpl, apiKey: ' example-key ' });
  const result = await client.callTool({ name: 'score_location_risk', arguments: coordinates });
  assert.equal(fetchImpl.mock.callCount(), 1);
  const [url, request] = fetchImpl.mock.calls[0].arguments;
  assert.equal(url, 'https://www.crimewatches.com/api/mcp');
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

test('bounds response data and maps upstream errors without leaking upstream text', async (t) => {
  const responses = [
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

  for (const pattern of [/monthly API quota/, /rate limit/, /HTTP 502/, /unusable response/, /unusable response/]) {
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

test('all three tools return live data through stdio', {
  skip: process.env.CRIMEWATCH_LIVE_SMOKE !== '1',
  timeout: 50_000,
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
});

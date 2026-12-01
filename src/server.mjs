import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const endpoint = 'https://www.crimewatches.com/api/mcp';
const maxResponseBytes = 1024 * 1024;
const timeoutMs = 15_000;

const cityId = z.string().trim().min(1).max(100).describe('CrimeWatch city_id from list_covered_cities');
const days = z.number().int().min(7).max(90).optional().describe('Reporting window in days, default 30');
const tools = {
  score_location_risk: {
    title: 'Score location risk',
    description: 'Score police-reported incident risk around a coordinate. Returns coverage, confidence, and local categories. Archived cities can include a citywide percentile and seasonal history.',
    inputSchema: z.strictObject({
      lat: z.number().min(-90).max(90).describe('Latitude in decimal degrees'),
      lng: z.number().min(-180).max(180).describe('Longitude in decimal degrees'),
      radius_km: z.number().min(0.25).max(5).optional().describe('Radius in kilometers, default 1'),
      days,
      city_id: cityId.optional(),
    }),
  },
  compare_cities_risk: {
    title: 'Compare city incident data',
    description: 'Compare police-reported incident totals, period trends, and offense categories for two covered cities. Reporting practices vary by jurisdiction.',
    inputSchema: z.strictObject({ city_a: cityId, city_b: cityId, days }),
  },
  list_covered_cities: {
    title: 'List covered cities',
    description: 'Find CrimeWatch city IDs and see coverage granularity, incident counts, and data freshness.',
    inputSchema: z.strictObject({
      country_code: z.string().trim().regex(/^[a-z]{2}$/i).optional().describe('Two-letter country code, such as CA'),
      query: z.string().trim().min(1).max(100).optional().describe('City name or ID substring'),
      limit: z.number().int().min(1).max(50).optional().describe('Maximum cities to return, default 20'),
    }),
  },
};

function toolError(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

async function readJson(response) {
  if (!response.body) throw new Error('Missing response body');

  const decoder = new TextDecoder();
  let bytes = 0;
  let json = '';
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxResponseBytes) throw new Error('Response too large');
    json += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(json + decoder.decode());
}

async function callHostedTool(fetchImpl, apiKey, name, args, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (apiKey) headers['X-API-Key'] = apiKey;

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.any([signal, timeout]),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) return toolError('CrimeWatch rate limit reached. Wait and try again.');
      if (response.status === 401 || response.status === 403) {
        return toolError('CrimeWatch authentication failed. Check CRIMEWATCH_API_KEY.');
      }
      return toolError(`CrimeWatch service request failed (HTTP ${response.status}).`);
    }

    const payload = await readJson(response);
    if (payload?.jsonrpc !== '2.0' || payload.id !== 1) throw new Error('Invalid JSON-RPC envelope');
    switch (payload.error?.code) {
      case -32001: return toolError('CrimeWatch authentication failed. Check CRIMEWATCH_API_KEY.');
      case -32029: return toolError('CrimeWatch monthly API quota is exhausted.');
      case -32602: return toolError('CrimeWatch could not process these arguments. Check the location and city IDs.');
    }

    const data = payload.result?.structuredContent;
    if (payload.error || payload.result?.isError || !data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Invalid tool response');
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent: data,
    };
  } catch {
    if (timeout.aborted) return toolError('CrimeWatch service request timed out.');
    if (signal.aborted) return toolError('CrimeWatch service request was canceled.');
    return toolError('CrimeWatch service returned an unusable response or could not be reached.');
  }
}

export function createCrimeWatchServer({ apiKey, fetchImpl = fetch } = {}) {
  const server = new McpServer({ name: 'crimewatch-mcp', version }, {
    capabilities: { tools: {} },
    instructions: 'Use CrimeWatch for environmental location context. Interpret risk with coverage, confidence, and provenance. Citywide percentiles compare locations within the same city.',
  });
  const key = apiKey?.trim();
  for (const [name, config] of Object.entries(tools)) {
    server.registerTool(name, {
      ...config,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, (args, { mcpReq }) => callHostedTool(fetchImpl, key, name, args, mcpReq.signal));
  }
  return server;
}

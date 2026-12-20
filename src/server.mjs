import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const endpoint = 'https://crimewatches.com/api/mcp';
const maxResponseBytes = 1024 * 1024;
const timeoutMs = 15_000;

const cityId = z.string().trim().min(1).max(100).describe('CrimeWatch city_id from list_covered_cities');
const days = z.number().int().min(7).max(90).optional().describe('Reporting window in days, default 30');
const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);

const tools = {
  score_location_risk: {
    title: 'Score location risk',
    description: 'Score police-reported incident risk around a coordinate pair or street address. Returns coverage, confidence, decision signals, and local categories. Archived cities include citywide percentiles and seasonal history. Pass attest=true or as_of=YYYY-MM with CRIMEWATCH_API_KEY for signed Ed25519 Risk Attestations or reproducible historical cutoffs.',
    inputSchema: z.strictObject({
      lat: lat.optional().describe('Latitude in decimal degrees; provide together with lng'),
      lng: lng.optional().describe('Longitude in decimal degrees; provide together with lat'),
      address: z.string().trim().min(1).max(200).optional().describe('Street address or place name instead of lat/lng; uncached addresses may be sent to Nominatim'),
      country_code: z.string().trim().regex(/^[a-z]{2,3}$/i).optional().describe('Optional ISO 3166-1 alpha-2 or alpha-3 country override, such as CA or KEN'),
      radius_km: z.number().min(0.25).max(5).optional().describe('Radius in kilometers, default 1'),
      days,
      city_id: cityId.optional(),
      occupancy_type: z.enum(['office', 'multifamily', 'retail_day', 'retail_24h', 'hospitality', 'warehouse']).optional().describe('Optional commercial occupancy profile for day/night and peril-weighted scoring'),
      as_of: z.string().trim().regex(/^20[1-3][0-9]-(0[1-9]|1[0-2])$/).optional().describe('Optional deterministic historical cutoff month (YYYY-MM); requires CRIMEWATCH_API_KEY'),
      attest: z.boolean().optional().describe('Request a signed Ed25519 JWS Risk Attestation verifiable via JWKS (costs 2 units; requires CRIMEWATCH_API_KEY)'),
    }).refine(
      (value) => (value.lat !== undefined && value.lng !== undefined && value.address === undefined)
        || (value.address !== undefined && value.lat === undefined && value.lng === undefined),
      { message: 'Provide either lat and lng together or an address, not both.' },
    ),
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
  find_matching_corridors: {
    title: 'Find matching corridors',
    description: 'Inverse spatial discovery over a covered city’s verified H3 intelligence grid. Finds top distinct corridors (>= 1 km apart) matching safety, after-dark, 3-year trend, flood/wildfire, lighting, and transit constraints, reporting any unavailable layers.',
    inputSchema: z.strictObject({
      city_id: cityId,
      profile_preset: z.enum(['balanced', 'night_walker', 'family_quiet', 'commuter_transit', 'commercial_daytime']).optional().describe('Preset weighting profile'),
      anchor_lat: lat.optional().describe('Optional anchor latitude; provide together with anchor_lng'),
      anchor_lng: lng.optional().describe('Optional anchor longitude; provide together with anchor_lat'),
      max_distance_km: z.number().min(0.5).max(40).optional().describe('Maximum distance from anchor in kilometers'),
      max_harm_pct: z.number().int().min(1).max(100).optional().describe('Maximum citywide harm percentile (1-100)'),
      max_exposure_pct: z.number().int().min(1).max(100).optional().describe('Maximum exposure-adjusted percentile (1-100)'),
      max_night_share_pct: z.number().int().min(1).max(100).optional().describe('Maximum after-dark incident share percentage (1-100)'),
      trend_preference: z.enum(['any', 'stable_or_improving', 'improving_only']).optional().describe('3-year trajectory filter'),
      exclude_high_flood: z.boolean().optional().describe('Exclude cells with high flood hazard where layer is available'),
      exclude_high_wildfire: z.boolean().optional().describe('Exclude cells with high wildfire hazard where layer is available'),
      min_lit_pct: z.number().int().min(0).max(100).optional().describe('Minimum street lighting coverage percentage (0-100)'),
      min_transit_500m: z.number().int().min(0).max(50).optional().describe('Minimum transit stops within 500m (0-50)'),
      max_emergency_km: z.number().min(0.5).max(25).optional().describe('Maximum distance to nearest emergency facility in kilometers'),
      limit: z.number().int().min(1).max(10).optional().describe('Maximum corridors to return (1-10, default 5)'),
    }).refine(
      (value) => (value.anchor_lat === undefined) === (value.anchor_lng === undefined),
      { message: 'Provide both anchor_lat and anchor_lng together, or omit both.' },
    ),
  },
  verify_risk_attestation: {
    title: 'Verify risk attestation',
    description: 'Cryptographically verify a CrimeWatch Ed25519 JWS Risk Attestation token against active and retired JWKS keys, confirming authenticity, spec_sha256 match, and zero-demographic-proxy claims.',
    inputSchema: z.strictObject({
      token: z.string().trim().min(20).max(8192).describe('Compact JWS token returned by score_location_risk with attest=true'),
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
      case -32001:
        return toolError(
          apiKey
            ? 'CrimeWatch authentication failed. Check CRIMEWATCH_API_KEY.'
            : 'CrimeWatch API key required for signed attestations (attest=true) and historical snapshots (as_of). Set CRIMEWATCH_API_KEY (free 100 calls/month or $10/1,000 Agent Credit Packs at https://crimewatches.com/developers/#pricing).',
        );
      case -32029:
        return toolError(
          apiKey
            ? 'CrimeWatch monthly API quota and credit balance are exhausted. Top up Agent Credit Packs at https://crimewatches.com/developers/#pricing.'
            : 'CrimeWatch anonymous sandbox daily limit (25 metered calls/24h) or burst limit reached. Set CRIMEWATCH_API_KEY (free 100 calls/month or $10/1,000 Agent Credit Packs at https://crimewatches.com/developers/#pricing).',
        );
      case -32602:
        return toolError('CrimeWatch could not process these arguments. Check the location, corridor filters, attestation token, or city IDs.');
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
    instructions: 'Use CrimeWatch for non-FCRA environmental location context with zero demographic proxies. Interpret risk with coverage, confidence, decision signals, and provenance. Citywide percentiles compare locations within the same city. Anonymous sandbox allows 25 metered calls/24h (list_covered_cities and verify_risk_attestation are unlimited); set CRIMEWATCH_API_KEY for higher volume, attest=true, and as_of.',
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

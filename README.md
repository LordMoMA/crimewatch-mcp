# CrimeWatch MCP

Connect a local MCP client to CrimeWatch for police-reported location risk, city comparisons, and coverage. The server runs over stdio and forwards tool calls to the hosted CrimeWatch API. It supports Node.js 22 or later. Use the latest security patch for your Node.js release line. The development and release toolchain uses Node.js 26 LTS. [Node.js releases](https://nodejs.org/en/about/previous-releases)

## Install a release

Add this entry to a client that supports local MCP servers. [npm package](https://www.npmjs.com/package/@crimewatches/mcp-server)

```json
{
  "mcpServers": {
    "crimewatch": {
      "command": "npx",
      "args": ["-y", "@crimewatches/mcp-server@0.1.1"]
    }
  }
}
```

For clients that support MCP bundles, download and import `crimewatch.mcpb`. The release also provides a versioned npm tarball. [GitHub releases](https://github.com/LordMoMA/crimewatch-mcp/releases)

## Run from source

```sh
npm ci
```

Add the following to a client that supports local MCP servers. Use absolute paths to Node.js and to this checkout.

```json
{
  "mcpServers": {
    "crimewatch": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/crimewatch-mcp/src/cli.mjs"]
    }
  }
}
```

The hosted service accepts anonymous sandbox calls subject to rate limits. For a metered account, set `CRIMEWATCH_API_KEY` in the MCP client's secret environment. Free developer keys include 100 REST or MCP calls per month. [Developer dashboard](https://www.crimewatches.com/developers/)

## Tools

| Tool | Sample arguments |
| --- | --- |
| `list_covered_cities` | `{"country_code":"CA","query":"toronto","limit":1}` |
| `score_location_risk` | `{"lat":43.6534,"lng":-79.3841,"city_id":"toronto","radius_km":1,"days":30}` |
| `compare_cities_risk` | `{"city_a":"toronto","city_b":"us-ny-new-york","days":30}` |

Start with coverage and check `confidence_grade`, `granularity`, and `window.data_through` when interpreting a location score. For `h3-harm-smoothed-v3`, the score ranks smoothed, harm-weighted incident totals for the coordinate's H3 cell against other cells in the same city. The `severity_ratio` compares the local mix of offenses with the city average. Seasonal baselines depend on archive coverage and model validation. Use the data for environmental location context. [Methodology and limitations](https://www.crimewatches.com/methodology/)

## Glama listing

[![CrimeWatch MCP score on Glama](https://glama.ai/mcp/servers/LordMoMA/crimewatch-mcp/badges/score.svg)](https://glama.ai/mcp/servers/LordMoMA/crimewatch-mcp)

Browse the tool schemas and quality score on the [CrimeWatch MCP listing](https://glama.ai/mcp/servers/LordMoMA/crimewatch-mcp), or connect to the hosted endpoint below from [Glama MCP Inspector](https://glama.ai/mcp/inspector).

## Try the hosted service

This anonymous request returns coverage for Toronto without installing a client or creating a key.

```sh
curl --fail-with-body https://www.crimewatches.com/api/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_covered_cities","arguments":{"query":"toronto","limit":1}}}'
```

Tool arguments, including coordinates, are sent to `https://www.crimewatches.com/api/mcp`. If configured, the API key is sent in the `X-API-Key` header. Keep keys in the client's secret environment and use public test locations when sharing examples.

## Verify a release

```sh
npm test
CRIMEWATCH_LIVE_SMOKE=1 npm test
npm pack --dry-run
```

The live test checks all three tools over stdio against the public sandbox. Keep the package, bundle manifest, and Registry metadata versions in sync. Publish the npm package before pushing the matching version tag, so the Registry can verify both the npm package and the GitHub bundle. [MCP Registry publishing guide](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/quickstart.mdx)

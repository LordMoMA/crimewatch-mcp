#!/usr/bin/env bash
set -euo pipefail

mkdir -p "${1:?Provide an output directory}"
output="$(cd "$1" && pwd)"
cd "$(dirname "$0")/.."

version="$(node -p 'require("./package.json").version')"
test "$(node -p 'require("./manifest.json").version')" = "$version"
test "$(node -p 'require("./server.json").version')" = "$version"

bundle_dir="$(mktemp -d)"
trap 'rm -rf -- "$bundle_dir"' EXIT
cp LICENSE README.md manifest.json package.json package-lock.json "$bundle_dir/"
cp -R src "$bundle_dir/src"
(cd "$bundle_dir" && npm ci --omit=dev --ignore-scripts)
npm exec --yes --package @anthropic-ai/mcpb@2.1.2 -- mcpb pack "$bundle_dir" "$output/crimewatch.mcpb"
npm pack --pack-destination "$output"

bundle_sha="$(shasum -a 256 "$output/crimewatch.mcpb" | cut -d' ' -f1)"
bundle_url="https://github.com/LordMoMA/crimewatch-mcp/releases/download/v$version/crimewatch.mcpb"
jq --arg url "$bundle_url" --arg sha "$bundle_sha" '
  .packages += [{
    registryType: "mcpb",
    identifier: $url,
    fileSha256: $sha,
    transport: {type: "stdio"}
  }]
' server.json > "$output/server.json"

#!/bin/bash
# Build @impz/client and pack the tarball npm publishes, in
# build/npm/. Prints the tarball's path.
#
#   scripts/release/pack-client.sh
#
# The workspace package.json points `exports` at src/, so the CLI and the
# tests read the source with no build step. The packed manifest points at
# dist/ only, drops the dev fields, and must hold no catalog: or workspace:
# version, which an npm install cannot resolve.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
package=$root/adapters/client
stage=$root/build/npm/imp-client

(cd "$package" && bun run build >&2)

rm -rf "$stage"
mkdir -p "$stage"
cp -R "$package/dist" "$package/README.md" "$root/LICENSE" "$stage/"

# a catalog: dependency becomes the catalog's exact version, so an install
# resolves what the workspace tested and a new upstream release cannot reach it
jq --slurpfile workspace "$root/package.json" '
  .dependencies |= with_entries(
    if .value == "catalog:" then .value = $workspace[0].workspaces.catalog[.key] else . end
  )
  | del(.scripts, .devDependencies)
  | .exports = {
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./identity": { types: "./dist/identity.d.ts", default: "./dist/identity.js" },
      "./internal": { types: "./dist/internal.d.ts", default: "./dist/internal.js" }
    }
  | .files = ["dist"]
  | .sideEffects = false
  | .publishConfig = { access: "public" }
' "$package/package.json" > "$stage/package.json"

if grep -Eq '"(catalog|workspace):' "$stage/package.json"; then
  echo "pack-client: the packed package.json still has a catalog: or workspace: version" >&2
  exit 1
fi

if ! jq -e '.dependencies | all(.[]; type == "string" and test("^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?(\\+[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$"))' "$stage/package.json" > /dev/null; then
  echo "pack-client: a packed dependency is not an exact version" >&2
  exit 1
fi

name=$(cd "$stage" && npm pack --silent --pack-destination "$root/build/npm")
echo "$root/build/npm/$name"

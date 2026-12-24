#!/bin/bash
# Build @impz/testing and pack the tarball npm publishes, in build/npm/.
# Prints the tarball's path.
#
#   scripts/release/pack-testing.sh
#
# The package is impd itself on stand-ins, so the bundle holds every private
# @impz package and ssh2, whose bun patch an install from npm would not apply.
# Its source imports each daemon module by its own entry, never the testing
# barrel, which would pull msw and faker into the bundle.
# Each other package the bundle imports becomes a dependency on the catalog's
# exact version, and @impz/client one on this release's version. An exact pin keeps
# a new upstream release out of an install; an optional peer keeps a caret range,
# since the consumer installs it.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
package=$root/testing/testing
stage=$root/build/npm/imp-testing
declarations=$root/build/npm/imp-testing-types

rm -rf "$stage" "$declarations"
mkdir -p "$stage/dist"

# every catalog package but ssh2 stays outside the bundle; ssh2's native
# addons stay out too, since ssh2 falls back to JavaScript without them
mapfile -t externals < <(jq -r '.workspaces.catalog | keys[] | select(. != "ssh2")' "$root/package.json")

external_args=(--external @impz/client --external cpu-features --external '*.node')

for name in "${externals[@]}"; do
  external_args+=(--external "$name")
done

bun build "$package/src/index.ts" --target=bun --format=esm \
  --outfile "$stage/dist/index.js" "${external_args[@]}" >&2

# the test identity issuer is a second entry, so a test that needs no impd loads none of impd
bun build "$package/src/identity/index.ts" --target=bun --format=esm \
  --outfile "$stage/dist/identity.js" "${external_args[@]}" >&2

"$root/node_modules/.bin/tsrs" -p "$root/testing/tsconfig.testing-dts.json" \
  --outDir "$declarations" >&2

for name in index start-test-impd test-token types; do
  cp "$declarations/testing/testing/src/$name.d.ts" "$stage/dist/"
done

mkdir "$stage/dist/identity" "$stage/dist/stand-in"

cp "$declarations/testing/testing/src/stand-in/create-ready-imp.d.ts" "$stage/dist/stand-in/"

for name in index create-test-identity-issuer; do
  cp "$declarations/testing/testing/src/identity/$name.d.ts" "$stage/dist/identity/"
done

cp "$package/README.md" "$root/LICENSE" "$stage/"

# the packages the bundle imports, read from the specifiers that match $1;
# a name outside the catalog is no package, so the match drops it
read_imports() {
  { grep -ohE "($1)\"[^\"./][^\"]*\"" "$stage/dist/index.js" "$stage/dist/identity.js" || true; } |
    sed -E "s/^($1)\"//; s/\"\$//" |
    sed -E 's#^(@[^/]+/[^/]+|[^@/][^/]*).*#\1#' | sort -u | jq -R . | jq -s .
}

# a package the bundle loads only through import() serves a setting that a test turns on, such
# as acme-client for HTTPS, so it is an optional peer that the consumer installs to use it
imported=$(read_imports 'from ?|import ?|require\(')
loaded=$(read_imports 'import ?\(')

version=$(jq -r .version "$package/package.json")

jq --slurpfile workspace "$root/package.json" --argjson imported "$imported" \
  --argjson loaded "$loaded" --arg version "$version" '
  $workspace[0].workspaces.catalog as $catalog
  | ($loaded - $imported | map(select($catalog[.] != null))) as $optional
  | .dependencies = (
      [$imported[] | select($catalog[.] != null) | { key: ., value: $catalog[.] }]
      | from_entries
      | . + { "@impz/client": $version }
    )
  | .peerDependencies = ([$optional[] | { key: ., value: ("^" + $catalog[.]) }] | from_entries)
  | .peerDependenciesMeta = ([$optional[] | { key: ., value: { optional: true } }] | from_entries)
  | del(.scripts, .devDependencies)
  | .exports = {
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./identity": { types: "./dist/identity/index.d.ts", default: "./dist/identity.js" }
    }
  | .files = ["dist"]
  | .publishConfig = { access: "public" }
' "$package/package.json" > "$stage/package.json"

if grep -Eq '"(catalog|workspace):' "$stage/package.json"; then
  echo "pack-testing: the packed package.json still has a catalog: or workspace: version" >&2
  exit 1
fi

if ! jq -e '.dependencies | all(.[]; type == "string" and test("^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?(\\+[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$"))' "$stage/package.json" > /dev/null; then
  echo "pack-testing: a packed dependency is not an exact version" >&2
  exit 1
fi

name=$(cd "$stage" && npm pack --silent --pack-destination "$root/build/npm")
echo "$root/build/npm/$name"

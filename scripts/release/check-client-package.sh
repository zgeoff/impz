#!/bin/bash
# Install a packed @impz/client (scripts/release/pack-client.sh) into an empty
# project, as a user would, and check that it imports under plain Node, with
# no Bun and no workspace, and that its types check in a strict project. The
# programs for both live in adapters/client/smoke/, and the types are also
# checked against the code of the two sketches in docs/design/outside/, a
# controller and a plugin that use the public API alone.
#
#   scripts/release/check-client-package.sh build/npm/impz-client-X.Y.Z.tgz
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
smoke=$root/adapters/client/smoke
sketches=$root/docs/design/outside
tarball=$(realpath "$1")
project=$(mktemp -d)
trap 'rm -rf "$project"' EXIT

cd "$project"
npm init -y > /dev/null
npm pkg set type=module
npm install --no-audit --no-fund --silent "$tarball"

echo "node $(node --version)"

# the import under plain Node, and the README's examples against the published
# declarations only; both run here, where the tarball is installed
cp "$smoke/import-check.mjs" "$smoke/run-readme-example.ts" .
cp "$smoke/declarations.tsconfig.json" tsconfig.json

for sketch in controller plugin; do
  awk '/^```ts$/ { on = 1; next } /^```$/ { on = 0 } on' "$sketches/$sketch.md" > "$sketch.ts"

  # an empty file would type-check
  if ! grep -q "from '@impz/client'" "$sketch.ts"; then
    echo "check-client-package: no code that uses @impz/client in $sketches/$sketch.md" >&2
    exit 1
  fi
done

node import-check.mjs "$(tar -xOzf "$tarball" package/package.json | jq -r .version)"

# no skipLibCheck, so the bundled declarations are checked too, which needs
# the optional peer @opentelemetry/api (the README says so)
npm install --no-audit --no-fund --silent @opentelemetry/api
"$root/node_modules/.bin/tsc" -p tsconfig.json
echo "the declarations, the README example and both sketches check in a strict project"

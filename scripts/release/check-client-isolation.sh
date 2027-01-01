#!/bin/bash
# Check that scripts/release/check-client-package.sh refuses a client that
# needs impd. Plants an import of impd in a copy of the sources, packs the
# copy, and expects the check of that package to fail on the import: once for
# code that runs, and once for a type that the client exports through a schema
# file of the API.
#
#   scripts/release/check-client-isolation.sh
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

make_copy() {
  local copy=$1
  mkdir -p "$copy"/{adapters,docs/design,libs,scripts,services}
  cp "$root"/package.json "$root"/tsconfig*.json "$root/LICENSE" "$copy/"
  cp -R "$root/adapters/client" "$copy/adapters/"
  cp -R "$root/libs/api" "$root/libs/shared" "$copy/libs/"
  cp -R "$root/scripts/release" "$copy/scripts/"
  cp -R "$root/docs/design/outside" "$copy/docs/design/"

  # a small impd to import, which resolves here as the real one does in the
  # workspace, so only the installed package can lack it
  mkdir "$copy/services/daemon"
  echo '{ "name": "@impz/daemon", "type": "module", "exports": { "./planted": "./planted.ts" } }' \
    > "$copy/services/daemon/package.json"
  cat > "$copy/services/daemon/planted.ts" << 'EOF'
export interface Planted {
  readonly code: string;
}
export function buildPlanted(): Planted {
  return { code: 'PLANTED' };
}
EOF

  ln -s "$root/node_modules" "$copy/"
}

expect_refusal() {
  local copy=$1 error=$2 tarball output

  tarball=$("$copy/scripts/release/pack-client.sh" 2> "$work/pack.log") || {
    cat "$work/pack.log" >&2
    exit 1
  }

  if output=$("$copy/scripts/release/check-client-package.sh" "$tarball" 2>&1); then
    echo "check-client-isolation: a client that imports impd passed the package check" >&2
    exit 1
  fi

  if ! grep -Eq "$error" <<< "$output" || grep 'error TS' <<< "$output" | grep -Ev "$error" > /dev/null; then
    echo "check-client-isolation: the package check failed, but not on the import of impd alone:" >&2
    echo "$output" >&2
    exit 1
  fi
}

make_copy "$work/runtime"
cat >> "$work/runtime/adapters/client/src/index.ts" << 'EOF'
import { buildPlanted } from '@impz/daemon/planted';
export const readPlantedCode = (): string => buildPlanted().code;
EOF
expect_refusal "$work/runtime" "Cannot find package '@impz/daemon'"
echo "a client that runs code of impd is refused"

make_copy "$work/type"
cat >> "$work/type/libs/api/src/generated/leases/lease-schema.ts" << 'EOF'
export type { Planted } from '@impz/daemon/planted';
EOF
echo "export type { Planted } from './generated/leases/lease-schema';" >> "$work/type/libs/api/src/index.ts"
echo "export type { Planted } from '@impz/api';" >> "$work/type/adapters/client/src/index.ts"
expect_refusal "$work/type" "error TS[0-9]+: Cannot find module .*'@impz/daemon/planted'"
echo "a client whose types name a type of impd is refused"

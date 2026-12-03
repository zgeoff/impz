#!/bin/bash
# Install a packed @impz/pulumi (scripts/release/pack-pulumi.sh) into an empty Bun project, as a
# program would, and import it. Nothing is published, and no impd or pulumi CLI runs.
#
#   scripts/release/check-pulumi-package.sh build/npm/impz-pulumi-X.Y.Z.tgz
set -euo pipefail

tarball=$(realpath "$1")
project=$(mktemp -d)
trap 'rm -rf "$project"' EXIT

version=$(tar -xzOf "$tarball" package/package.json | jq -r .version)

cd "$project"
echo '{"name":"impz-pulumi-check","private":true,"type":"module"}' > package.json

# an isolated install exposes only the declared dependencies, so one the manifest misses fails the
# import, where a hoisted install would hide it
printf '[install]\nlinker = "isolated"\n' > bunfig.toml

bun add "$tarball" > /dev/null

cat > check.ts << 'TS'
import * as impz from '@impz/pulumi';

const names = ['Provider', 'Token', 'Secret', 'Grant', 'Network', 'NetworkMember', 'Image', 'ImageAlias', 'Template'];

for (const name of names) {
  if (typeof Reflect.get(impz, name) !== 'function') {
    throw new Error(`@impz/pulumi has no ${name}`);
  }
}

if (typeof impz.getIdentityJwks !== 'function') {
  throw new Error('@impz/pulumi has no getIdentityJwks');
}

console.log('imported @impz/pulumi');
TS

bun check.ts

installed=node_modules/@impz/pulumi/package.json

if [ "$(jq -r .pulumi.version "$installed")" != "$version" ] || [ "$(jq -r .pulumi.server "$installed")" != "github://api.github.com/zgeoff/impz" ]; then
  echo "check-pulumi-package: the installed package does not name the release's plugin" >&2
  exit 1
fi

if [ "$(jq -r .version node_modules/@impz/pulumi/sdk/package.json)" != "$version" ]; then
  echo "check-pulumi-package: the SDK's version differs from the package's" >&2
  exit 1
fi

echo "the installed package imports, and names the plugin of release $version"

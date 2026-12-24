#!/bin/bash
# Pack the tarball npm publishes for @impz/pulumi, in build/npm/. Prints the tarball's path.
#
#   scripts/release/pack-pulumi.sh
#
# The package is the generated SDK, compiled to JavaScript with .d.ts files. A consumer's compiler
# checks any .ts file it resolves under the consumer's own flags, such as noImplicitOverride and
# noUnusedLocals, which the generated source fails, and skipLibCheck covers only .d.ts files. So the
# tarball holds no .ts source. The plugin the SDK talks to is no part of it: Pulumi downloads that
# from the release, by the pluginDownloadURL in the SDK, so the packed manifest carries no
# dependency of the plugin. The SDK's own package.json stays in the tarball, because its utilities
# read the version from it, and the `pulumi` section of that file tells Pulumi which plugin the
# package needs.
#
# Env: IMP_NPM_DIR (default build/npm in the repo) is the output directory.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
package=$root/apps/pulumi
out=${IMP_NPM_DIR:-$root/build/npm}
mkdir -p "$out"
# the script prints the tarball path, so it is absolute whatever IMP_NPM_DIR was
out=$(cd "$out" && pwd)

# tsc reads a backslash in a path as a separator, so everything the script builds sits in a temp
# directory, whose name is safe, and only the tarball moves to the output directory
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
stage=$work/stage
mkdir -p "$stage"
cp "$root/LICENSE" "$stage/"

# compile a copy of the SDK, with @pulumi/pulumi resolved from the workspace's install
cp -R "$package/sdk" "$work/src"
pulumi_dir=$(cd "$package/node_modules/@pulumi/pulumi" && pwd -P)
# jq writes the paths as JSON strings, so a quote or backslash in one cannot break the file
jq -n \
  --arg types "$root/node_modules/@types" \
  --arg pulumi "$pulumi_dir" \
  --arg src "$work/src" \
  --arg out "$stage/sdk" '
  {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      declaration: true,
      strict: false,
      skipLibCheck: true,
      resolveJsonModule: true,
      types: [],
      typeRoots: [$types],
      paths: { "@pulumi/pulumi": [$pulumi], "@pulumi/pulumi/*": [($pulumi + "/*")] },
      rootDir: $src,
      outDir: $out
    },
    include: [($src + "/**/*.ts")]
  }
' > "$work/tsconfig.json"
"$root/node_modules/.bin/tsc" -p "$work/tsconfig.json"
cp "$package/sdk/package.json" "$stage/sdk/package.json"

# an installed copy has no repo around it, so the README's links into the repo point at GitHub
sed 's#](\.\./\.\./#](https://github.com/zgeoff/impz/blob/main/#g' "$package/README.md" > "$stage/README.md"

# the dependency is the catalog's exact version, so an install resolves what the workspace tested;
# the manifest takes the pulumi section from the SDK's own package.json
jq --slurpfile workspace "$root/package.json" --slurpfile sdk "$package/sdk/package.json" '
  {
    name,
    version,
    description,
    license,
    repository: { type: "git", url: "git+https://github.com/zgeoff/impz.git", directory: "apps/pulumi" },
    type,
    exports: { ".": { types: "./sdk/index.d.ts", default: "./sdk/index.js" } },
    files: ["sdk", "README.md", "LICENSE"],
    dependencies: { "@pulumi/pulumi": $workspace[0].workspaces.catalog["@pulumi/pulumi"] },
    engines,
    pulumi: $sdk[0].pulumi,
    publishConfig: { access: "public" }
  }
' "$package/package.json" > "$stage/package.json"

if grep -Eq '"(catalog|workspace):' "$stage/package.json"; then
  echo "pack-pulumi: the packed package.json still has a catalog: or workspace: version" >&2
  exit 1
fi

mkdir "$work/packed"
# npm's first start on a CI runner takes seconds, and Bun already runs there
packed=$(cd "$stage" && bun pm pack --quiet --destination "$work/packed")
name=$(basename "$packed")
mv "$packed" "$out/$name"
echo "$out/$name"

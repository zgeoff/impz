#!/usr/bin/env bash
# Runs every experiment of the spike and prints each command with its output.
# Usage: ./run.sh | tee results/run.txt
# Needs pulumi, bun and node on PATH, python3 for a file server, and a checkout that ran `bun install`.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
BUN_DIR="$(dirname "$(readlink -f "$(command -v bun)")")"
PULUMI_DIR="$(dirname "$(readlink -f "$(command -v pulumi)")")"
NODE_DIR="$(dirname "$(node -p process.execPath)")"
BASE_PATH="$BUN_DIR:$PULUMI_DIR:/usr/bin:/bin"
FULL_PATH="$NODE_DIR:$BASE_PATH"
PORT=8765
VERSION=0.0.1

export PULUMI_CONFIG_PASSPHRASE=dummy PULUMI_SKIP_UPDATE_CHECK=true PULUMI_AUTOMATION_API_SKIP_VERSION_CHECK=1
export NO_COLOR=1

cleanup() {
  kill "$IMPD_PID" "$HTTP_PID" 2> /dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT
IMPD_PID=""
HTTP_PID=""

section() { printf '\n## %s\n' "$1"; }
show() {
  printf '\n$ %s\n' "$*" | sed -e "s#$WORK#<work>#g;s#$HERE#<spike>#g"
  "$@" 2>&1 | sed -e "s#$WORK#<work>#g;s#$HERE#<spike>#g"
}

# a fresh program folder, state folder and PULUMI_HOME for one experiment
fresh() {
  NAME="$1"
  PROG="$WORK/$NAME/program"
  mkdir -p "$PROG" "$WORK/$NAME/state"
  cp "$HERE/program/package.json" "$HERE/program/bun.lock" "$HERE/program/index.ts" \
    "$HERE/program/explicit-provider.ts" "$PROG/"
  (cd "$PROG" && bun install --frozen-lockfile > /dev/null 2>&1)
  export PULUMI_HOME="$WORK/$NAME/home"
  export PULUMI_BACKEND_URL="file://$WORK/$NAME/state"
  printf 'name: impz-spike\nruntime: bun\n' > "$PROG/Pulumi.yaml"
  (cd "$PROG" && pulumi stack init dev > /dev/null 2>&1)
}

# pulumi up in the program folder with the given PATH
up() {
  local path="$1"
  shift
  printf '\n$ pulumi up --yes --skip-preview   (PATH=%s)\n' "$(echo "$path" | sed -e "s#$BUN_DIR#<bun>#;s#$PULUMI_DIR#<pulumi>#;s#$NODE_DIR#<node>#")"
  (cd "$PROG" && env PATH="$path" "$@" pulumi up --yes --skip-preview --non-interactive --color never 2>&1 |
    sed -e "s#$WORK#<work>#g" | grep -v '^$')
}

yaml() { printf '%s\n' "$@" > "$PROG/Pulumi.yaml"; }

section "Versions"
show pulumi version
show bun --version
show node --version

section "Stand-in impd"
(cd "$HERE/provider" && bun stand-in-impd.ts > "$WORK/impd.json" 2>&1) &
IMPD_PID=$!
sleep 3
IMP_URL="$(jq -r .url "$WORK/impd.json")"
export IMP_URL IMP_TOKEN="$(jq -r .token "$WORK/impd.json")"
echo "impd on stand-ins from @impz/testing, at $IMP_URL"

section "1. The plugin on Bun, with @impz/client imported as source, from a local path"
fresh bun-local
yaml 'name: impz-spike' 'runtime: bun' 'plugins:' '  providers:' '    - name: impz' "      version: $VERSION" "      path: $HERE/provider"
show cat "$HERE/provider/pulumi-resource-impz"
cp "$PROG/index.ts" "$PROG/index.bak"
up "$FULL_PATH"
show bash -c "cd '$PROG' && pulumi stack output --non-interactive --color never"

section "2. The provider's config reaches the plugin?"
cp "$PROG/explicit-provider.ts" "$PROG/index.ts"
up "$FULL_PATH"
cp "$PROG/index.bak" "$PROG/index.ts"

section "3. The plugin as a Node bundle"
fresh node-local
mkdir -p "$WORK/node-plugin"
show bun build "$HERE/provider/main.ts" --target node --format esm --outfile "$WORK/node-plugin/main.mjs"
{
  echo '#!/usr/bin/env node'
  cat "$WORK/node-plugin/main.mjs"
} > "$WORK/node-plugin/pulumi-resource-impz"
chmod +x "$WORK/node-plugin/pulumi-resource-impz"
rm "$WORK/node-plugin/main.mjs"
yaml 'name: impz-spike' 'runtime: bun' 'plugins:' '  providers:' '    - name: impz' "      version: $VERSION" "      path: $WORK/node-plugin"
show bash -c "head -c 60 '$WORK/node-plugin/pulumi-resource-impz'; echo; ls -l '$WORK/node-plugin' | sed 1d"
up "$FULL_PATH"

section "4. The plugin as a single executable from bun build --compile"
fresh compiled-local
mkdir -p "$WORK/compiled-plugin"
show bun build "$HERE/provider/main.ts" --compile --outfile "$WORK/compiled-plugin/pulumi-resource-impz"
show bash -c "ls -l '$WORK/compiled-plugin' | sed 1d"
yaml 'name: impz-spike' 'runtime: bun' 'plugins:' '  providers:' '    - name: impz' "      version: $VERSION" "      path: $WORK/compiled-plugin"
up "$BASE_PATH"

section "5. pluginDownloadURL on a clean PULUMI_HOME, with the Node bundle as the tarball"
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$(uname -m)" in x86_64) ARCH=amd64 ;; aarch64 | arm64) ARCH=arm64 ;; *) ARCH="$(uname -m)" ;; esac
TARBALL="pulumi-resource-impz-v$VERSION-$OS-$ARCH.tar.gz"
mkdir -p "$WORK/serve"
show tar -czf "$WORK/serve/$TARBALL" -C "$WORK/node-plugin" pulumi-resource-impz
show bash -c "tar -tzvf '$WORK/serve/$TARBALL' | sed 's/ [^ ]*:[^ ]* / /'"
(cd "$WORK/serve" && exec python3 -m http.server "$PORT" --bind 127.0.0.1 > "$WORK/http.log" 2>&1) &
HTTP_PID=$!
sleep 1
fresh download
yaml 'name: impz-spike' 'runtime: bun'
echo "PULUMI_HOME is new, and holds no plugins folder:"
show bash -c "ls '$PULUMI_HOME' 2>&1"
up "$FULL_PATH" SPIKE_PLUGIN_URL="http://127.0.0.1:$PORT"
show bash -c "pulumi plugin ls | grep -E 'NAME|impz'"
show bash -c "ls '$PULUMI_HOME/plugins'"
echo
echo "the file server's log:"
sed -e 's/^[^"]*"//;s/" .*//' "$WORK/http.log"

section "6. pulumi plugin install, on another clean PULUMI_HOME"
export PULUMI_HOME="$WORK/install-home"
show pulumi plugin install resource impz "$VERSION" --server "http://127.0.0.1:$PORT"
show bash -c "pulumi plugin ls | grep -E 'NAME|impz'"

section "7. The Node bundle's tarball on a machine with no node"
fresh no-node
yaml 'name: impz-spike' 'runtime: bun'
up "$BASE_PATH" SPIKE_PLUGIN_URL="http://127.0.0.1:$PORT"

section "8. The compiled executable's tarball on a machine with no node"
mkdir -p "$WORK/serve2"
tar -czf "$WORK/serve2/$TARBALL" -C "$WORK/compiled-plugin" pulumi-resource-impz
kill "$HTTP_PID"
(cd "$WORK/serve2" && exec python3 -m http.server "$PORT" --bind 127.0.0.1 > "$WORK/http2.log" 2>&1) &
HTTP_PID=$!
sleep 1
fresh no-node-compiled
yaml 'name: impz-spike' 'runtime: bun'
up "$BASE_PATH" SPIKE_PLUGIN_URL="http://127.0.0.1:$PORT"

section "9. Where pluginDownloadURL points on GitHub (read-only request, no release exists)"
export PULUMI_HOME="$WORK/github-home"
show bash -c "env -u GITHUB_TOKEN -u GH_TOKEN pulumi plugin install resource impz 0.0.1 --server github://api.github.com/zgeoff/impz --logtostderr -v=9 2>&1 | grep -o 'full plugin download url: [^\"]*'"

section "10. One host builds the executable for every platform (built, not run)"
mkdir -p "$WORK/cross"
for target in bun-linux-x64 bun-linux-arm64 bun-darwin-x64 bun-darwin-arm64; do
  show bun build "$HERE/provider/main.ts" --compile "--target=$target" --outfile "$WORK/cross/$target"
done
show bash -c "ls -l '$WORK/cross' | awk '{print \$5, \$9}'"

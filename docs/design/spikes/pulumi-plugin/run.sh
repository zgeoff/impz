#!/usr/bin/env bash
# Runs every experiment of the spike and prints each command with its output.
# Usage: ./run.sh | tee results/run.txt
# Run it with `set -o pipefail` in the calling shell, so that tee does not hide a failed run.
# Needs pulumi, bun and node on PATH, python3 for a file server, curl, setsid, and a checkout that
# ran `bun install`. It exits 1 when a command exits with another status than its experiment
# expects, and when the file server cannot bind its port.
set -u
set -o pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
BUN_BIN="$(command -v bun)"
PULUMI_BIN="$(command -v pulumi)"
PULUMI_DIR="$(dirname "$(readlink -f "$PULUMI_BIN")")"
NODE_DIR="$(dirname "$(node -p process.execPath)")"
# The "no node" runs get a PATH that holds only symlinks to what a Bun program needs, so a node in
# /usr/bin, or beside bun or pulumi, stays out of reach.
NONODE_BIN="$WORK/no-node-bin"
FULL_PATH="$NODE_DIR:$NONODE_BIN"
PORT="${SPIKE_PORT:-8765}"
VERSION=0.0.1

export PULUMI_CONFIG_PASSPHRASE=dummy PULUMI_SKIP_UPDATE_CHECK=true PULUMI_AUTOMATION_API_SKIP_VERSION_CHECK=1
export NO_COLOR=1

IMPD_PID=""
HTTP_PID=""
FAILURES=0
EXPECT=0
EXPECT_OUTPUT=""

# Each background job runs in a process group of its own (setsid), so that a kill reaches the
# processes it started as well as its shell.
stop_group() {
  local pid="$1"
  [ -n "$pid" ] || return 0
  kill -- "-$pid" 2> /dev/null
  wait "$pid" 2> /dev/null
  return 0
}
cleanup() {
  stop_group "$IMPD_PID"
  stop_group "$HTTP_PID"
  rm -rf "$WORK"
}
trap cleanup EXIT

die() {
  echo "run.sh: $*" >&2
  exit 1
}

mkdir -p "$NONODE_BIN"
ln -s "$BUN_BIN" "$NONODE_BIN/bun"
ln -s "$PULUMI_BIN" "$NONODE_BIN/pulumi"
for plugin in "$PULUMI_DIR"/pulumi-*; do
  ln -s "$plugin" "$NONODE_BIN/$(basename "$plugin")"
done
for tool in env bash sh dirname readlink; do
  ln -s "$(command -v "$tool")" "$NONODE_BIN/$tool"
done
[ -e "$NONODE_BIN/node" ] && die "node is in the no-node PATH"

section() { printf '\n## %s\n' "$1"; }

# expect <status> <command...>: the command is meant to exit with this status
expect() {
  EXPECT="$1"
  shift
  "$@"
}

# count a command as a failure when its status is not the one its experiment expects
settle() {
  local status="$1" want="$2"
  if [ "$status" -ne "$want" ]; then
    echo "!! exit status $status, expected $want"
    FAILURES=$((FAILURES + 1))
  fi
}

show() {
  local want="$EXPECT"
  EXPECT=0
  printf '\n$ %s\n' "$*" | sed -e "s#$WORK#<work>#g;s#$HERE#<spike>#g"
  "$@" 2>&1 | sed -e "s#$WORK#<work>#g;s#$HERE#<spike>#g"
  settle "${PIPESTATUS[0]}" "$want"
}

# a fresh program folder, state folder and PULUMI_HOME for one experiment
fresh() {
  NAME="$1"
  PROG="$WORK/$NAME/program"
  mkdir -p "$PROG" "$WORK/$NAME/state"
  cp "$HERE/program/package.json" "$HERE/program/bun.lock" "$HERE/program/index.ts" \
    "$HERE/program/explicit-provider.ts" "$PROG/"
  (cd "$PROG" && bun install --frozen-lockfile > /dev/null 2>&1) || die "bun install failed in $PROG"
  export PULUMI_HOME="$WORK/$NAME/home"
  export PULUMI_BACKEND_URL="file://$WORK/$NAME/state"
  printf 'name: impz-spike\nruntime: bun\n' > "$PROG/Pulumi.yaml"
  (cd "$PROG" && pulumi stack init dev > /dev/null 2>&1) || die "pulumi stack init failed in $PROG"
}

# up <label> <path> [VAR=value...]: pulumi up in the program folder with the given PATH. When
# EXPECT_OUTPUT is set, the output must hold that text.
up() {
  local want="$EXPECT" label="$1" path="$2" text="$EXPECT_OUTPUT"
  EXPECT=0
  EXPECT_OUTPUT=""
  shift 2
  printf '\n$ pulumi up --yes --skip-preview   (PATH=%s)\n' "$label"
  (cd "$PROG" && env PATH="$path" "$@" pulumi up --yes --skip-preview --non-interactive --color never 2>&1 |
    sed -e "s#$WORK#<work>#g" -e '/^$/d' | tee "$WORK/up.out")
  settle "$?" "$want"
  if [ -n "$text" ] && ! grep -q -F "$text" "$WORK/up.out"; then
    echo "!! the output lacks: $text"
    FAILURES=$((FAILURES + 1))
  fi
}

yaml() { printf '%s\n' "$@" > "$PROG/Pulumi.yaml"; }

# serve <folder>: a file server on the port. It writes a probe file with a fresh random text into
# <folder>, and the server counts as ours only when the port is free first and then answers with
# that text, so another run's listener on the port never passes.
serve() {
  local dir="$1" i
  if (exec 3<> "/dev/tcp/127.0.0.1/$PORT") 2> /dev/null; then
    die "port $PORT is already in use; stop the other listener or set SPIKE_PORT"
  fi
  head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$dir/probe"
  # shellcheck disable=SC2016 # the inner shell expands the arguments
  setsid bash -c 'cd "$1" && exec python3 -m http.server "$2" --bind 127.0.0.1' _ "$dir" "$PORT" \
    > "$WORK/http.log" 2>&1 &
  HTTP_PID=$!
  for _ in $(seq 50); do
    if ! kill -0 "$HTTP_PID" 2> /dev/null; then
      die "the file server exited, so port $PORT is taken or the server failed: $(tail -n 3 "$WORK/http.log")"
    fi
    if curl -sf "http://127.0.0.1:$PORT/probe" | cmp -s - "$dir/probe" && kill -0 "$HTTP_PID" 2> /dev/null; then
      return 0
    fi
    sleep 0.1
  done
  die "the file server on port $PORT did not serve $dir/probe"
}

section "Versions"
show pulumi version
show bun --version
show node --version

section "Stand-in impd"
# shellcheck disable=SC2016 # the inner shell expands the arguments
setsid bash -c 'cd "$1" && exec bun stand-in-impd.ts' _ "$HERE/provider" > "$WORK/impd.json" 2>&1 &
IMPD_PID=$!
for _ in $(seq 100); do
  jq -e .url "$WORK/impd.json" > /dev/null 2>&1 && break
  kill -0 "$IMPD_PID" 2> /dev/null || die "the stand-in impd exited: $(cat "$WORK/impd.json")"
  sleep 0.1
done
jq -e .url "$WORK/impd.json" > /dev/null 2>&1 || die "the stand-in impd printed no url"
IMP_URL="$(jq -r .url "$WORK/impd.json")"
IMP_TOKEN="$(jq -r .token "$WORK/impd.json")"
export IMP_URL IMP_TOKEN
echo "impd on stand-ins from @impz/testing, at $IMP_URL"

section "1. The plugin on Bun, with @impz/client imported as source, from a local path"
fresh bun-local
yaml 'name: impz-spike' 'runtime: bun' 'plugins:' '  providers:' '    - name: impz' "      version: $VERSION" "      path: $HERE/provider"
show cat "$HERE/provider/pulumi-resource-impz"
cp "$PROG/index.ts" "$PROG/index.bak"
up "<node>:<no-node-bin>" "$FULL_PATH"
show bash -o pipefail -c "cd '$PROG' && pulumi stack output --non-interactive --color never"

section "2. The provider's config reaches the plugin?"
cp "$PROG/explicit-provider.ts" "$PROG/index.ts"
up "<node>:<no-node-bin>" "$FULL_PATH"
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
show bash -o pipefail -c "head -c 60 '$WORK/node-plugin/pulumi-resource-impz'; echo; ls -l '$WORK/node-plugin' | sed 1d"
up "<node>:<no-node-bin>" "$FULL_PATH"

section "4. The plugin as a single executable from bun build --compile"
fresh compiled-local
mkdir -p "$WORK/compiled-plugin"
show bun build "$HERE/provider/main.ts" --compile --outfile "$WORK/compiled-plugin/pulumi-resource-impz"
show bash -o pipefail -c "ls -l '$WORK/compiled-plugin' | sed 1d"
yaml 'name: impz-spike' 'runtime: bun' 'plugins:' '  providers:' '    - name: impz' "      version: $VERSION" "      path: $WORK/compiled-plugin"
up "<no-node-bin>" "$NONODE_BIN"

section "5. pluginDownloadURL on a clean PULUMI_HOME, with the Node bundle as the tarball"
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$(uname -m)" in x86_64) ARCH=amd64 ;; aarch64 | arm64) ARCH=arm64 ;; *) ARCH="$(uname -m)" ;; esac
TARBALL="pulumi-resource-impz-v$VERSION-$OS-$ARCH.tar.gz"
mkdir -p "$WORK/serve"
show tar -czf "$WORK/serve/$TARBALL" -C "$WORK/node-plugin" pulumi-resource-impz
show bash -o pipefail -c "tar -tzvf '$WORK/serve/$TARBALL' | sed 's/ [^ ]*:[^ ]* / /'"
serve "$WORK/serve"
fresh download
yaml 'name: impz-spike' 'runtime: bun'
echo "PULUMI_HOME is new, and holds no plugins folder:"
show bash -o pipefail -c "ls '$PULUMI_HOME' 2>&1"
up "<node>:<no-node-bin>" "$FULL_PATH" SPIKE_PLUGIN_URL="http://127.0.0.1:$PORT"
show bash -o pipefail -c "pulumi plugin ls | grep -E 'NAME|impz'"
show bash -o pipefail -c "ls '$PULUMI_HOME/plugins'"
echo
echo "the file server's log:"
grep -v '/probe ' "$WORK/http.log" | sed -e 's/^[^"]*"//;s/" .*//'

section "6. pulumi plugin install, on another clean PULUMI_HOME"
export PULUMI_HOME="$WORK/install-home"
show pulumi plugin install resource impz "$VERSION" --server "http://127.0.0.1:$PORT"
show bash -o pipefail -c "pulumi plugin ls | grep -E 'NAME|impz'"

section "7. The Node bundle's tarball on a machine with no node"
fresh no-node
yaml 'name: impz-spike' 'runtime: bun'
EXPECT_OUTPUT="exit status 127" expect 1 up "<no-node-bin>" "$NONODE_BIN" SPIKE_PLUGIN_URL="http://127.0.0.1:$PORT"

section "8. The compiled executable's tarball on a machine with no node"
mkdir -p "$WORK/serve2"
tar -czf "$WORK/serve2/$TARBALL" -C "$WORK/compiled-plugin" pulumi-resource-impz
show bash -o pipefail -c "ls -l '$WORK/serve2' | sed 1d"
stop_group "$HTTP_PID"
serve "$WORK/serve2"
fresh no-node-compiled
yaml 'name: impz-spike' 'runtime: bun'
up "<no-node-bin>" "$NONODE_BIN" SPIKE_PLUGIN_URL="http://127.0.0.1:$PORT"

section "9. Where pluginDownloadURL points on GitHub (read-only request, no release exists)"
export PULUMI_HOME="$WORK/github-home"
# Pulumi exits non-zero on the 404 that it gets, so the output goes to a file and the checks read it
printf '\n$ pulumi plugin install resource impz 0.0.1 --server github://api.github.com/zgeoff/impz --logtostderr -v=9\n'
env -u GITHUB_TOKEN -u GH_TOKEN pulumi plugin install resource impz 0.0.1 \
  --server github://api.github.com/zgeoff/impz --logtostderr -v=9 > "$WORK/github.log" 2>&1
settle "$?" 1
grep -o -E 'full plugin download url: [^"]*|404 HTTP error fetching plugin from [^ ]*' "$WORK/github.log" | sort -u
grep -q '404 HTTP error fetching plugin' "$WORK/github.log" || {
  echo "!! the GitHub lookup did not return 404"
  FAILURES=$((FAILURES + 1))
}

section "10. One host builds the executable for every platform (built, not run)"
mkdir -p "$WORK/cross"
for target in bun-linux-x64 bun-linux-arm64 bun-darwin-x64 bun-darwin-arm64; do
  show bun build "$HERE/provider/main.ts" --compile "--target=$target" --outfile "$WORK/cross/$target"
done
show bash -o pipefail -c "ls -l '$WORK/cross' | awk '{print \$5, \$9}'"

[ "$FAILURES" -eq 0 ] || die "$FAILURES command(s) exited with an unexpected status"

// Each command works in both coreutils and BusyBox.
export const WRITE_SCRIPT = [
  'set -e',

  // An exit before the content is read still drains stdin, because the writer
  // would meet a closed pipe whose EPIPE hides this exit and its message.
  "trap 'cat >/dev/null' EXIT",

  // A signal alone ends the shell with no EXIT trap, which would leave the lock of an edit behind.
  "trap 'exit 143' TERM",
  'target=$1',
  'if [ -L "$target" ]; then',
  '  target=$(readlink -f "$target") || { echo "cannot resolve the symlink $1" >&2; exit 1; }',
  'fi',
  'if [ -d "$target" ]; then echo "$1 is a directory" >&2; exit 1; fi',
  'dir=$(dirname "$target")',
  'mkdir -p "$dir"',
  'tmp=$(mktemp "$dir/.imp-write.XXXXXX")',
  'trap \'rm -f "$tmp"; cat >/dev/null\' EXIT',
  'cat > "$tmp"',
  'if [ -e "$target" ]; then mode=$(stat -c %a "$target"); else mode=$(printf %o $((0666 & ~$(umask)))); fi',
  'chmod "$mode" "$tmp"',
  'if [ -n "$2" ]; then',
  '  key=$(basename "$target" | sha256sum)',
  `  lock="$dir/.imp-edit-\${key%% *}"`,
  '  mkdir "$lock" || { echo "cannot lock $target for editing; check for another edit and read the file again" >&2; exit 1; }',
  '  trap \'rmdir "$lock"; rm -f "$tmp"; cat >/dev/null\' EXIT',
  '  digest=$(sha256sum < "$target") || exit 1',
  `  [ "\${digest%% *}" = "$2" ] || { echo "file changed during edit; read it again" >&2; exit 1; }`,
  'fi',
  'mv -f "$tmp" "$target"',
  'if [ -n "$2" ]; then rmdir "$lock"; fi',
  'trap - EXIT',
].join('\n');

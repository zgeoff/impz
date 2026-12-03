import type { CommandRunner } from '../../../platform/process/run-command';
import { runChecked, runCommand } from '../../../platform/process/run-command';
import { parsePartHashOutput } from './parse-part-hash-output';
import type { PartHash } from './types';

export type RunPartHashes = (paths: readonly string[], signal: AbortSignal) => Promise<PartHash[]>;

// The child prints no file name, so a name with a backslash or a newline cannot change its output.
const HASH_SCRIPT = `
for path in "$@"; do
  size=$(stat -c %s -- "$path") || exit 1
  digest=$(sha256sum < "$path") || exit 1
  echo "$size \${digest%% *}"
done
`;

// The hash runs in a child at idle I/O priority and the lowest CPU priority, so it never competes
// with a wake. The child reads the size and streams each file, so no part is ever read into memory
// here. An abort kills the child.
export async function runPartHashes(
  paths: readonly string[],
  signal: AbortSignal,
  run: CommandRunner = runCommand,
): Promise<PartHash[]> {
  if (paths.length === 0) {
    return [];
  }

  const output = await runChecked(
    ['ionice', '-c3', 'nice', '-n19', 'sh', '-c', HASH_SCRIPT, 'sh', ...paths],
    { signal },
    run,
  );

  return parsePartHashOutput(output, paths.length);
}

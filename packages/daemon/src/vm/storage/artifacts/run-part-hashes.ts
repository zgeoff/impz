import { stat } from 'node:fs/promises';
import { runCommand } from '@impz/process-bun';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { runChecked } from '../../../platform/process/run-checked';
import { parsePartHashOutput } from './parse-part-hash-output';
import type { PartHash } from './types';

export type RunPartHashes = (paths: readonly string[], signal: AbortSignal) => Promise<PartHash[]>;

// The child reads the file on its stdin and prints no file name, so a name with a backslash or a
// newline cannot change its output. `exec` makes sha256sum the child itself, so an abort kills it.
const HASH_SCRIPT = 'exec sha256sum < "$1"';

// Each hash runs in a child at idle I/O priority and the lowest CPU priority, so it never competes
// with a wake. The child streams the file, so no part is ever read into memory here. An abort kills
// the running child.
export async function runPartHashes(
  paths: readonly string[],
  signal: AbortSignal,
  run: CommandRunner = runCommand,
): Promise<PartHash[]> {
  const lines: string[] = [];

  for (const path of paths) {
    signal.throwIfAborted();

    const info = await stat(path);

    const output = await runChecked(
      ['ionice', '-c3', 'nice', '-n19', 'sh', '-c', HASH_SCRIPT, 'sh', path],
      { signal },
      run,
    );

    lines.push(`${String(info.size)} ${output.split(' ')[0] ?? ''}`);
  }

  return parsePartHashOutput(lines.join('\n'), paths.length);
}

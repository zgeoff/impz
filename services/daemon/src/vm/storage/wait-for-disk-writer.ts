import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CommandRunner } from '../../platform/process/command-runner';
import { runChecked } from '../../platform/process/run-checked';

// The turn dies with impd. A resize2fs that outlives it holds this directory lock until exit.
// Open an existing directory through a descriptor because flock with a path can create a file.
const LOCK = 'exec 9< "$1" && flock -x 9';

export async function waitForDiskWriter(disk: string, run: CommandRunner): Promise<void> {
  const directory = dirname(disk);

  try {
    await stat(directory);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return;
    }

    throw error;
  }

  await runChecked(['sh', '-c', LOCK, 'sh', directory], {}, run);
}

export async function resizeFilesystem(disk: string, run: CommandRunner): Promise<void> {
  // A child that first takes the lock after recovery must never start a late write. Check
  // its current parent under the lock, not the PPID the shell remembered at launch.
  const resize = `${LOCK} && read -r _ _ _ owner _ < /proc/$$/stat && [ "$owner" = "$2" ] && exec resize2fs -f "$3"`;

  await runChecked(['sh', '-c', resize, 'sh', dirname(disk), String(process.pid), disk], {}, run);
}

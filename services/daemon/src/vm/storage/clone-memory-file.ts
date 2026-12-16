import type { CommandRunner } from '../../platform/process/command-runner';
import { runChecked } from '../../platform/process/run-checked';

// the copy runs under the imp's lock: a hung one costs the sleep a Full snapshot
const CLONE_TIMEOUT_MS = 120_000;

// Copies a memory file into another, sharing blocks when the filesystem can and keeping its holes.
export async function cloneMemoryFile(from: string, to: string, run: CommandRunner): Promise<void> {
  await runChecked(
    ['cp', '--reflink=auto', '--sparse=always', from, to],
    { signal: AbortSignal.timeout(CLONE_TIMEOUT_MS) },
    run,
  );
}

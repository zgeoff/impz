import { statSync } from 'node:fs';
import type { CommandRunner } from '../../../platform/process/run-command';
import { runChecked, runCommand } from '../../../platform/process/run-command';
import { parseSha256sumOutput } from './parse-sha256sum-output';

export interface PartHash {
  readonly sizeBytes: number;
  readonly sha256: string;
}

export type RunPartHashes = (paths: readonly string[]) => Promise<PartHash[]>;

// The hash runs in a child at idle I/O priority and the lowest CPU priority, so it never competes
// with a wake. The child streams each file, so no part is ever read into memory here.
export async function runPartHashes(
  paths: readonly string[],
  run: CommandRunner = runCommand,
): Promise<PartHash[]> {
  if (paths.length === 0) {
    return [];
  }

  const output = await runChecked(
    ['ionice', '-c3', 'nice', '-n19', 'sha256sum', '--', ...paths],
    {},
    run,
  );

  const digests = parseSha256sumOutput(output, paths.length);

  // an artifact's files never change after its row is committed, so the size read after the hash
  // is the size that was hashed
  return paths.map((path, index) => ({
    sizeBytes: statSync(path).size,
    sha256: digests[index] ?? '',
  }));
}

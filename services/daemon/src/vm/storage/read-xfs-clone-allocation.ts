import { existsSync } from 'node:fs';
import { toSettledResult } from '@zgeoff/std';
import { EXTENT_FLAGS, readSyncedExtentBatch } from './read-extents';
import type { readExtents } from './read-extents';

const EXTENT_DEADLINE_MS = 20_000;

export async function readXfsCloneAllocation(
  paths: readonly string[],
  readExtentsForFile: typeof readExtents,
  now: () => number,
): Promise<number | null> {
  const deadline = now() + EXTENT_DEADLINE_MS;
  let bytes = 0;

  for (const path of paths.filter((name) => existsSync(name))) {
    const result = await toSettledResult(
      readExtentsForFile(path, deadline, now, readSyncedExtentBatch),
    );

    if (result.status === 'rejected' || !result.value.isComplete) {
      return null;
    }

    for (const extent of result.value.extents) {
      if ((extent.flags & (EXTENT_FLAGS.shared | EXTENT_FLAGS.delalloc)) === 0) {
        bytes += extent.length;
      }
    }
  }

  return bytes;
}

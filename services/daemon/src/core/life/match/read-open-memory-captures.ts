import type { DurableQueries } from '@impz/durable';
import { readOpenCaptures } from '../../../platform/db/read-open-captures';
import { parseCapturedMemory } from '../../../vm/runtime/memory-capture-params';
import type { MemoryCaptureParams } from '../../../vm/runtime/memory-capture-params';

// The guests whose memory an open capture takes, an undoing one included: after recovery, each is a
// capture whose undo could not finish, and its guest may still be paused.
export async function readOpenMemoryCaptures(
  db: DurableQueries,
): Promise<readonly MemoryCaptureParams[]> {
  const open = await readOpenCaptures(db);

  return open.flatMap((operation) => {
    const memory = parseCapturedMemory(operation.params);

    return memory === undefined ? [] : [memory];
  });
}

import { rmSync } from 'node:fs';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { toReplayDiskId } from '../../vm/storage/to-replay-disk-id';

// Removes the working disk that a ticket's replay builds its checkpoints on, and its folder
export async function removeReplayDisk(
  storage: Pick<StorageBackend, 'removeImpDisk' | 'resolveImpPaths'>,
  ticketId: string,
): Promise<void> {
  const workingId = toReplayDiskId(ticketId);

  await storage.removeImpDisk(workingId, []);

  rmSync(storage.resolveImpPaths(workingId).directory, { recursive: true, force: true });
}

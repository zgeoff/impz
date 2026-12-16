import type { StorageBackend } from '../../vm/storage/storage-backend';

// The storage, with each artifact commit taking delayMs, as a commit on a slow disk would.
export function buildSlowCommitStorage<TStorage extends Pick<StorageBackend, 'renameArtifact'>>(
  storage: TStorage,
  delayMs: number,
): TStorage {
  return {
    ...storage,
    renameArtifact: async (from, to) => {
      await Bun.sleep(delayMs);
      await storage.renameArtifact(from, to);
    },
  };
}

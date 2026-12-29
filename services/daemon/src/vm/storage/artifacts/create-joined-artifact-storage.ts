import type { StorageBackend } from '../storage-backend';
import type { StorageGate } from '../storage-gate';

type WritingStorage = Pick<
  StorageBackend,
  'writeArtifactTree' | 'captureArtifactDisk' | 'renameArtifact'
>;

// Each step that writes an artifact's files before its row commits runs in the gate's `join`, so
// a sweep that holds the gate alone neither lists nor removes files that are about to be named.
export function createJoinedArtifactStorage<Storage extends WritingStorage>(
  storage: Storage,
  gate: Pick<StorageGate, 'join'>,
): Storage {
  return {
    ...storage,
    writeArtifactTree: (key, write, base) =>
      gate.join(() => storage.writeArtifactTree(key, write, base)),
    captureArtifactDisk: (key, impId) => gate.join(() => storage.captureArtifactDisk(key, impId)),
    renameArtifact: (from, to) => gate.join(() => storage.renameArtifact(from, to)),
  };
}

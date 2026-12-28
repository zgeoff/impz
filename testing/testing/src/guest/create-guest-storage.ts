import type { StorageBackend } from '@impz/daemon/host/vm/storage/storage-backend';
import { match } from 'ts-pattern';
import type { GuestServicesSnapshot } from './create-guest-services';
import type { TestGuests } from './create-test-guests';

export function createGuestStorage(
  guests: TestGuests,
): (storage: StorageBackend) => StorageBackend {
  const artifacts = new Map<string, GuestServicesSnapshot>();
  const stages = new Map<string, string>();

  return (storage) => ({
    ...storage,
    captureArtifactDisk: async (key, impId) => {
      const snapshot = guests.snapshotServices(impId);

      const bytes = await storage.captureArtifactDisk(key, impId);

      if (snapshot !== undefined) {
        artifacts.set(key, snapshot);
      }

      return bytes;
    },
    renameArtifact: async (from, to) => {
      await storage.renameArtifact(from, to);

      const snapshot = artifacts.get(from);

      if (snapshot !== undefined) {
        artifacts.delete(from);
        artifacts.set(to, snapshot);
      }
    },
    createImpDisk: async (impId, source) => {
      const snapshot = match(source)
        .with({ kind: 'imp' }, (disk) => guests.snapshotServices(disk.impId))
        .with({ kind: 'artifact' }, (disk) => artifacts.get(disk.key))
        .with({ kind: 'empty' }, (): undefined => {})
        .exhaustive();

      await storage.createImpDisk(impId, source);

      guests.restoreServices(impId, snapshot);
    },
    stageDisk: async (work, key) => {
      const mark = await storage.stageDisk(work, key);

      stages.set(work, key);

      return mark;
    },
    swapDisk: async (id, work, mark) => {
      const result = await storage.swapDisk(id, work, mark);

      const key = stages.get(work);

      if (result.kind === 'swapped' && key !== undefined) {
        guests.restoreServices(id, artifacts.get(key));
      }

      return result;
    },
    dropStage: async (work) => {
      await storage.dropStage(work);

      stages.delete(work);
    },
    removeArtifact: async (key) => {
      await storage.removeArtifact(key);

      artifacts.delete(key);
    },
    removeImpDisk: async (impId, checkpoints) => {
      await storage.removeImpDisk(impId, checkpoints);

      guests.removeGuest(impId);
    },
  });
}

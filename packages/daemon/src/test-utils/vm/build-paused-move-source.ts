import type { StorageBackend } from '../../vm/storage/storage-backend';

// Holds the first move source that the wrapped storage opens until the test lets it go, with its
// files open, as a slow read of the checkpoints would. Counts each source opened.
export function buildPausedMoveSource() {
  const opened = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const opens = { count: 0 };

  return {
    wrap: <TStorage extends Pick<StorageBackend, 'openMoveSource'>>(
      storage: TStorage,
    ): TStorage => ({
      ...storage,
      openMoveSource: async (checkpoints) => {
        const source = await storage.openMoveSource(checkpoints);

        opens.count += 1;

        if (opens.count === 1) {
          opened.resolve();

          await released.promise;
        }

        return source;
      },
    }),
    opened: opened.promise,
    release: () => {
      released.resolve();
    },
    countOpens: () => opens.count,
  };
}

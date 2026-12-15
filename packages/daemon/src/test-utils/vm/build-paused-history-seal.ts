import type { StorageBackend } from '../../vm/storage/storage-backend';

// Holds the seal of a checkpoint history until the test lets it go. The commit opens the history's
// part first and the seal opens it next, so the wrapper holds the second open of a part of an
// artifact whose key starts `ch-`.
export function buildPausedHistorySeal() {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const opens = { count: 0 };

  return {
    wrap: <TStorage extends Pick<StorageBackend, 'openPart'>>(storage: TStorage): TStorage => ({
      ...storage,
      openPart: async (key, part) => {
        opens.count += key.startsWith('ch-') ? 1 : 0;

        if (key.startsWith('ch-') && opens.count === 2) {
          reached.resolve();

          await released.promise;
        }

        return storage.openPart(key, part);
      },
    }),
    reached: reached.promise,
    release: () => {
      released.resolve();
    },
  };
}

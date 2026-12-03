import type { StorageBackend } from '../../vm/storage/storage-backend';

interface StoragePressure {
  readonly usedBytes: number;
  readonly availableBytes: number;
}

export function buildStubStoragePressure(
  pressure: Readonly<StoragePressure>,
): Pick<StorageBackend, 'readUsage'> {
  return {
    readUsage: () =>
      Promise.resolve({ usedBytes: pressure.usedBytes, availableBytes: pressure.availableBytes }),
  };
}

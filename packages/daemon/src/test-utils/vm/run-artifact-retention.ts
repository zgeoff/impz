import type { ImpDatabase } from '../../platform/db/open-database';
import { createArtifactRetention } from '../../vm/storage/artifacts/create-artifact-retention';
import type { StorageBackend } from '../../vm/storage/storage-backend';

// One pass of the retention reconciler, as impd's own run of it does: it marks the artifacts that
// nothing holds or names, and removes the files of each marked artifact.
export async function runArtifactRetention(
  host: Readonly<{ db: ImpDatabase; storage: Pick<StorageBackend, 'removeArtifact'> }>,
): Promise<void> {
  const retention = createArtifactRetention({ db: host.db, storage: host.storage });

  await retention.reconcile({
    signal: new AbortController().signal,
    log: { warning: () => {} },
    startOperation: () => Promise.reject(new Error('retention starts no operation')),
  });
}

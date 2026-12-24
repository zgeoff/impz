import type { OperationRunner } from '@impz/durable';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { createArtifactRetention } from '../vm/storage/artifacts/create-artifact-retention';
import type { StorageBackend } from '../vm/storage/storage-backend';
import type { ImpdStorage } from './create-impd-storage';

interface RetentionParts {
  readonly db: ImpDatabase;
  readonly storage: StorageBackend;
  readonly startOperation: OperationRunner<ImpTransaction>['start'];
}

// Hands impd's storage the pass that removes the artifacts nobody holds, and returns that retention.
export function connectArtifactRetention(
  stored: Pick<ImpdStorage, 'setRetention'>,
  parts: RetentionParts,
) {
  const retention = createArtifactRetention({ db: parts.db, storage: parts.storage });

  stored.setRetention(async () => {
    await retention.reconcile({
      signal: new AbortController().signal,
      log: getImpdLogger('events'),
      startOperation: parts.startOperation,
    });
  });

  return retention;
}

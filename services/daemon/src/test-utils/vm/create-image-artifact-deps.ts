import { createOperationRunner } from '@impz/durable';
import type { OperationRunner } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { toRefusalError } from '../../api/to-refusal-error';
import { loadConfig } from '../../config';
import { createArtifactOperation } from '../../core/files/artifacts/create-artifact-operation';
import { createArtifactSealer } from '../../core/files/artifacts/create-artifact-sealer';
import { createArtifactService } from '../../core/files/artifacts/create-artifact-service';
import type { ArtifactService } from '../../core/files/artifacts/types';
import type { ImpDatabase, ImpTransaction } from '../../platform/db/open-database';
import { startRealTimer } from '../../platform/process/start-real-timer';
import { writeTarRootfs } from '../../services/images/rootfs/write-tar-rootfs';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { writeDiskPart } from '../../vm/storage/write-disk-part';
import { createTestImageWriter } from './create-test-image-writer';
import { runArtifactRetention } from './run-artifact-retention';

type ArtifactStorage = Pick<
  StorageBackend,
  | 'writeArtifactTree'
  | 'captureArtifactDisk'
  | 'renameArtifact'
  | 'openPart'
  | 'readPartState'
  | 'removeArtifact'
>;

// impd's own limits, so a test's image tree passes where production's would.
const DEFAULT_BUILD = loadConfig({}).build;

interface ImageArtifactDepsOptions {
  readonly db: ImpDatabase;
  readonly storage: ArtifactStorage;
  readonly now: () => number;
}

// The artifact service and the retention pass that an image service reaches late, over a database
// and a storage the test already opened.
export function createImageArtifactDeps(options: Readonly<ImageArtifactDepsOptions>) {
  const operation = createArtifactOperation({
    db: options.db,
    storage: options.storage,
    writeTree: async (tarPath, directory, config) => {
      const refused = await writeTarRootfs(
        tarPath,
        directory,
        { maxBytes: DEFAULT_BUILD.imageMaxBytes, maxFiles: DEFAULT_BUILD.imageMaxFiles },
        { run: runCommand, spawn: Bun.spawn, startTimer: startRealTimer, config },
      );

      if (refused !== null) {
        throw toRefusalError(refused);
      }
    },
    writeFiles: writeDiskPart,
    now: options.now,
  });

  const runner: OperationRunner<ImpTransaction> = createOperationRunner({
    pause: () => Promise.resolve(),
    ids: buildTimeSortedIds(),
    withTransaction: (run) => options.db.transaction().execute(run),
    definitions: [operation.definition],
    changes: options.db.log.changes,
    now: options.now,
    log: { warning: () => {} },
  });

  const sealer = createArtifactSealer({
    run: runCommand,
    db: options.db,
    storage: options.storage,
    now: options.now,
  });

  const artifacts: ArtifactService = createArtifactService({
    db: options.db,
    storage: options.storage,
    now: options.now,
    publishingKeys: new Set(),
    findRunner: () => runner,
    createOperation: operation.definition,
    markLive: operation.markLive,
    forgetLive: operation.forgetLive,
    takeRefusal: operation.takeRefusal,
    takeFailure: operation.takeFailure,
    sealer,
    triggerSeal: () => {},
  });

  return {
    findArtifacts: () => artifacts,
    writeArtifact: createTestImageWriter({ db: options.db, artifacts }),
    readRetention: () => () => runArtifactRetention(options),
  };
}

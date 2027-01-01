import { readErrorCode } from '../api/read-error-code';
import type { Config } from '../config';
import type { Beginner } from '../core/events/create-beginner';
import { createStorageGc } from '../core/files/create-storage-gc';
import { trimImpLogs } from '../core/files/trim-imp-logs';
import { appendCapturedCheckpoint as appendCaptured } from '../features/checkpoints/append-captured-checkpoint';
import { checkpointCopies } from '../features/checkpoints/checkpoint-copies';
import type { ExposureStore } from '../features/public-exposure/create-exposure-store';
import type { Imps } from '../imps/imps/imp-service';
import type { ImpQueries } from '../platform/db/open-database';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import {
  readDatabaseBytes,
  removePartialCopy,
  writeScrubbedCopy,
} from '../platform/db/write-database-copy';
import { createApiAudit } from '../services/access/audit/api-audit';
import type { ApiAudit } from '../services/access/audit/api-audit';
import type { TokenStore } from '../services/access/auth/token-store';
import type { AccessTables } from '../services/access/storage/types';
import type { PolicyStore } from '../services/network-policy/types';
import type { SecretFiles } from '../services/secrets-and-grants/secrets/secret-files';
import type { SecretTables } from '../services/secrets-and-grants/storage/types';
import { buildBackupImps } from './build-backup-imps';
import { buildBackupPorts } from './build-backup-ports';
import { buildBackupStore } from './build-backup-store';
import { buildCheckpointDeps } from './build-checkpoint-deps';
import type { CheckpointCore } from './build-checkpoint-deps';
import { buildCheckpointStore, buildCopiedCheckpointStore } from './build-checkpoint-store';
import { buildForkDeps } from './build-fork-deps';
import type { ForkHost } from './build-fork-deps';
import { createBackupParts } from './create-backup-parts';
import type { createGrantCopies } from './create-grant-copies';
import { createHostWork } from './create-host-work';
import type { HostWorkSources } from './create-host-work';
import type { createImpdFiles } from './create-impd-files';
import type { ImpdStorage } from './create-impd-storage';
import { createImpdTemplates } from './create-impd-templates';
import type { createTemplateOperation } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import { readRestoredImage } from './read-restored-image';

export function createImpdServices(
  config: Config,
  deps: Readonly<ImpdDeps>,
  work: Readonly<{
    beginner: Pick<Beginner, 'begin' | 'runApart' | 'noteStored'>;
    capture: ReturnType<ImpdStorage['createCapture']>;
    templateOperation: ReturnType<typeof createTemplateOperation>;
    cleanUpOperation: HostWorkSources['cleanUpOperation'];
    backupOperations: HostWorkSources['backupOperations'];
    operations: HostWorkSources['operations'];
    creates: Pick<Imps['creates'], 'runCreate' | 'requireCreatable'>;
    saved: Awaited<ReturnType<typeof createImpdFiles>>;
    core: CheckpointCore;
  }>,
  parts: Readonly<{
    storage: Pick<
      ImpdStorage,
      | 'publishingKeys'
      | 'diskBudget'
      | 'images'
      | 'imagePublishing'
      | 'readRetention'
      | 'templateImages'
    >;
    imps: Imps;
    policies: Pick<PolicyStore, 'readCopied'>;
    secretFiles: SecretFiles;
    grantCopies: ReturnType<typeof createGrantCopies>;
    audit: ApiAudit;
    holdServicePorts: ForkHost['holdServicePorts'];
    secretTables: SecretTables;
    accessTables: AccessTables;
    tokens: TokenStore;
    exposures: Pick<ExposureStore, 'readLeft'>;
  }>,
) {
  const db = deps.db;
  const storage = deps.storage;
  const capture = work.capture.forImps(parts.imps, parts.storage.diskBudget);
  const saved = work.saved;
  const transactions = work.core.transactions;

  const forkDeps = buildForkDeps(config.memoryForks, work.core, {
    db,
    now: deps.clock.now,
    begin: work.beginner.begin,
    runApart: work.beginner.runApart,
    noteStored: work.beginner.noteStored,
    policies: parts.policies,
    exposures: parts.exposures,
    files: saved.files,
    hold: saved.forkHold,
    withImp: parts.imps.withImp,
    holdServicePorts: parts.holdServicePorts,
    captureDisk: capture.captureDisk,
    capturePaused: capture.capturePaused,
    readCheckpoint: (queries, impID, ref) =>
      checkpointCopies.findCheckpoint(buildCheckpointStore(queries), impID, ref),
    requireCreatable: work.creates.requireCreatable,
    runCreate: work.creates.runCreate,
    grants: parts.grantCopies,
    storage,
  });

  const checkpointDeps = buildCheckpointDeps(config, work.core, {
    db,
    now: deps.clock.now,
    files: saved.files,
    begin: work.beginner.begin,
    withImp: parts.imps.withImp,
    captureDisk: capture.captureDisk,
    startRestore: parts.imps.startRestore,
    storage,
    diskBudget: parts.storage.diskBudget,
    readRetention: parts.storage.readRetention,
  });

  const templates = createImpdTemplates({
    config,
    db,
    imps: parts.imps,
    captureDisk: capture.captureDisk,
    begin: work.beginner.begin,
    runOperation: work.templateOperation.run,
    templateImages: parts.storage.templateImages,
    images: parts.storage.images,
    now: deps.clock.now,
  });

  const gc = createStorageGc({
    db,
    storage,
    publishingKeys: parts.storage.publishingKeys,
    secretFiles: parts.secretFiles,
  });

  const hostWork = createHostWork(gc, { ...work, db });
  const vmLogs = { trim: () => trimImpLogs({ db, storage }) };

  // what the copy of an imp is read and made with, whichever part makes it
  const copyWork = {
    grants: parts.grantCopies,
    checkpoints: { readCopied: readCopiedCheckpoints, writeCopied: writeCopiedCheckpoint },
    creates: work.creates,
    captureDisk: capture.captureDisk,
    transactions,
  };

  const backupWork = {
    ...buildBackupPorts(config),
    ...createBackupParts({
      db,
      openDatabase: deps.openDatabase,
      now: deps.clock.now,
      guestArch: config.guestArch,
      transactions,
      files: saved.files,
      images: parts.storage.imagePublishing,
      secretTables: parts.secretTables,
      accessTables: parts.accessTables,
      tokens: parts.tokens,
    }),
    store: buildBackupStore({ db, transactions }),
    database: {
      readBytes: () => readDatabaseBytes(db),
      writeCopy: (path: string) => writeScrubbedCopy(db, path, deps.clock.now),
      removePartialCopy,
    },
    imps: buildBackupImps({
      ...copyWork,
      db,
      now: deps.clock.now,
      imps: parts.imps,
      policies: parts.policies,
      readLeft: parts.exposures.readLeft,
    }),
    readImage: (image: Readonly<{ digest: string; name: string }>) =>
      readRestoredImage(db, image, deps.clock.now()),
    files: saved.files,
    transact: transactions.transact,
    runHold: saved.runHold,
    restoreHold: saved.restoreHold,
    keptHolder: saved.keptHolder,
    storage,
    diskBudget: parts.storage.diskBudget,
    now: deps.clock.now,
  };

  return {
    forkDeps,
    checkpointDeps,
    templates,
    gc,
    cleanUp: hostWork.cleanUp,
    vmLogs,
    copyWork,
    backupWork,
    backupCalls: { begin: work.beginner.begin, runOperation: hostWork.runBackupOperation },
    audit: parts.audit,
    captureDiagnosis: capture.captureDiagnosis,
  };
}

function readCopiedCheckpoints(path: 'same' | 'kept', queries: ImpQueries, impID: string) {
  return checkpointCopies.readCopied(path, buildCheckpointStore(queries), impID);
}

function writeCopiedCheckpoint(
  trx: ImpTransaction,
  impID: string,
  checkpoint: Readonly<{ id: string; label: string | null }>,
  atMs: number,
): Promise<void> {
  return checkpointCopies.writeCopied(buildCopiedCheckpointStore(trx), impID, checkpoint, atMs);
}

export type ImpdServices = Readonly<ReturnType<typeof createImpdServices>>;

export function appendCapturedCheckpoint(
  trx: ImpTransaction,
  atMs: number,
  id: string,
): Promise<void> {
  return appendCaptured(buildCheckpointStore(trx), atMs, id);
}

export function createImpdAudit(deps: Readonly<ImpdDeps>, accessTables: AccessTables): ApiAudit {
  return createApiAudit({
    db: accessTables,
    background: deps.background,
    now: deps.clock.now,
    readErrorCode,
  });
}

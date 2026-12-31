import type { Config } from '../config';
import type { Transactions } from '../core/tables/create-transactions';
import { createDiskFork } from '../features/forks/create-disk-fork';
import { createCheckpointService } from '../imp-ops/checkpoints/checkpoint-service';
import type { CheckpointServiceDeps } from '../imp-ops/checkpoints/checkpoint-service';
import { createTemplateService } from '../imps/images/template-service';
import type { Imps } from '../imps/imps/imp-service';
import type { SecretFiles } from '../network/broker/secrets/secret-files';
import type { EgressService } from '../network/egress/egress-service';
import { createNetworkService } from '../network/networks/network-service';
import { createApiAudit } from '../services/access/audit/api-audit';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import type { AccessTables } from '../services/access/storage/types';
import { readErrorCode } from '../surface/read-error-code';
import type { ArtifactService } from '../vm/storage/artifacts/types';
import { createStorageGc } from '../vm/storage/create-storage-gc';
import { trimImpLogs } from '../vm/storage/trim-imp-logs';
import type { createImpdFiles } from './create-impd-files';
import type { ImpdStorage } from './create-impd-storage';
import type { ImpdDeps } from './impd-deps';

export { captureHooks } from '../imp-ops/checkpoints/checkpoint-service';

export function createImpdServices(
  config: Config,
  deps: Readonly<ImpdDeps>,
  work: Readonly<{
    capture: ReturnType<ImpdStorage['createCapture']>;
    creates: Pick<
      ReturnType<Imps['connectCreates']>,
      'startRestore' | 'runCreate' | 'requireCreatable'
    >;
    saved: Awaited<ReturnType<typeof createImpdFiles>>;
    transactions: Transactions;
  }>,
  parts: Readonly<{
    storage: Pick<ImpdStorage, 'publishingKeys' | 'diskBudget' | 'images' | 'readRetention'>;
    imps: Imps;
    artifacts: ArtifactService;
    egress: EgressService;
    secretFiles: SecretFiles;
    audit: ApiAudit;
    holdServicePorts: CheckpointServiceDeps['holdServicePorts'];
  }>,
) {
  const db = deps.db;
  const storage = deps.storage;
  const capture = work.capture.forImps(parts.imps, parts.storage.diskBudget);
  const saved = work.saved;
  const transactions = work.transactions;

  const forkDisk = createDiskFork({
    db,
    withImp: parts.imps.withImp,
    toApi: parts.imps.toApi,
    requireCreatable: work.creates.requireCreatable,
    runCreate: work.creates.runCreate,
    captureDisk: capture.captureDisk,
    readPartState: storage.readPartState,
    dropFiles: saved.files.dropFiles,
    transact: transactions.transact,
    hold: saved.forkHold,
    holdServicePorts: parts.holdServicePorts,
    requireLiveCredential,
    now: deps.clock.now,
  });

  const checkpoints = createCheckpointService({
    config,
    db,
    imps: parts.imps,
    startRestore: work.creates.startRestore,
    captureCheckpoint: capture.captureCheckpoint,
    forkDisk,
    holdServicePorts: parts.holdServicePorts,
    artifacts: parts.artifacts,
    readRetention: parts.storage.readRetention,
    storage,
    diskBudget: parts.storage.diskBudget,
  });

  const templates = createTemplateService({
    config,
    db,
    imps: parts.imps,
    storage,
    captureDisk: capture.captureDisk,
    files: saved.files,
    transactions,
    hold: saved.templateHold,
    diskBudget: parts.storage.diskBudget,
    requireNewName: parts.storage.images.requireNewName,
    runImageEviction: parts.storage.images.runImageEviction,
    clock: { now: deps.clock.now },
  });

  const networks = createNetworkService({
    db,
    requireLiveCredential,
    now: deps.clock.now,
    egress: parts.egress,
    imps: parts.imps,
  });

  const gc = createStorageGc({
    db,
    storage,
    publishingKeys: parts.storage.publishingKeys,
    secretFiles: parts.secretFiles,
  });

  const vmLogs = { trim: () => trimImpLogs({ db, storage }) };

  const backupWork = {
    captureDisk: capture.captureDisk,
    files: saved.files,
    transactions,
    runHold: saved.runHold,
    restoreHold: saved.restoreHold,
    keptHolder: saved.keptHolder,
    requireCreatable: work.creates.requireCreatable,
    runCreate: work.creates.runCreate,
    storage,
    diskBudget: parts.storage.diskBudget,
    now: deps.clock.now,
  };

  return { checkpoints, templates, networks, gc, vmLogs, backupWork, audit: parts.audit };
}

export type ImpdServices = Readonly<ReturnType<typeof createImpdServices>>;

export function createImpdAudit(deps: Readonly<ImpdDeps>, accessTables: AccessTables): ApiAudit {
  return createApiAudit({
    db: accessTables,
    background: deps.background,
    now: deps.clock.now,
    readErrorCode,
  });
}

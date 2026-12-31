import type { Config } from '../config';
import type { Transactions } from '../core/tables/create-transactions';
import { checkpointCopies } from '../features/checkpoints/checkpoint-copies';
import { createCheckpointService } from '../features/checkpoints/checkpoint-service';
import { createFork } from '../features/forks/create-fork';
import type { ForkDeps } from '../features/forks/create-fork';
import type { Imps } from '../imps/imps/imp-service';
import { createApiAudit } from '../services/access/audit/api-audit';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import type { TokenStore } from '../services/access/auth/token-store';
import type { AccessTables } from '../services/access/storage/types';
import type { EgressService } from '../services/network-policy/egress-service';
import { createNetworkService } from '../services/network-policy/network-service';
import type { SecretFiles } from '../services/secrets-and-grants/secrets/secret-files';
import type { SecretTables } from '../services/secrets-and-grants/storage/types';
import { readErrorCode } from '../surface/read-error-code';
import type { ArtifactService } from '../vm/storage/artifacts/types';
import { createStorageGc } from '../vm/storage/create-storage-gc';
import { trimImpLogs } from '../vm/storage/trim-imp-logs';
import { createBackupParts } from './create-backup-parts';
import type { createGrantCopies } from './create-grant-copies';
import type { createImpdFiles } from './create-impd-files';
import type { ImpdStorage } from './create-impd-storage';
import { createImpdTemplates } from './create-impd-templates';
import type { createTemplateOperation } from './create-parts';
import type { ImpdDeps } from './impd-deps';

export { captureHooks } from '../features/checkpoints/checkpoint-service';

export function createImpdServices(
  config: Config,
  deps: Readonly<ImpdDeps>,
  work: Readonly<{
    capture: ReturnType<ImpdStorage['createCapture']>;
    templateOperation: ReturnType<typeof createTemplateOperation>;
    creates: Pick<
      ReturnType<Imps['connectCreates']>,
      'startRestore' | 'runCreate' | 'requireCreatable'
    >;
    saved: Awaited<ReturnType<typeof createImpdFiles>>;
    transactions: Transactions;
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
    artifacts: ArtifactService;
    egress: EgressService;
    secretFiles: SecretFiles;
    grantCopies: ReturnType<typeof createGrantCopies>;
    audit: ApiAudit;
    holdServicePorts: ForkDeps['holdServicePorts'];
    secretTables: SecretTables;
    accessTables: AccessTables;
    tokens: TokenStore;
  }>,
) {
  const db = deps.db;
  const storage = deps.storage;
  const capture = work.capture.forImps(parts.imps, parts.storage.diskBudget);
  const saved = work.saved;
  const transactions = work.transactions;

  const forkImp = createFork({
    db,
    withImp: parts.imps.withImp,
    toApi: parts.imps.toApi,
    requireCreatable: work.creates.requireCreatable,
    runCreate: work.creates.runCreate,
    captureDisk: capture.captureDisk,
    capturePaused: capture.capturePaused,
    findCheckpoint: checkpointCopies.findCheckpoint,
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
    forkImp,
    artifacts: parts.artifacts,
    readRetention: parts.storage.readRetention,
    storage,
    diskBudget: parts.storage.diskBudget,
  });

  const templates = createImpdTemplates({
    config,
    db,
    imps: parts.imps,
    captureDisk: capture.captureDisk,
    runOperation: work.templateOperation.run,
    templateImages: parts.storage.templateImages,
    requireNewName: parts.storage.images.requireNewName,
    now: deps.clock.now,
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
    ...createBackupParts({
      db,
      guestArch: config.guestArch,
      transactions,
      files: saved.files,
      images: parts.storage.imagePublishing,
      secretTables: parts.secretTables,
      accessTables: parts.accessTables,
      tokens: parts.tokens,
    }),
    grants: parts.grantCopies,
    checkpoints: checkpointCopies,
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

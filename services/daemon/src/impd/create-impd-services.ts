import type { Config } from '../config';
import { createCheckpointService } from '../imp-ops/checkpoints/checkpoint-service';
import { createTemplateService } from '../imps/images/template-service';
import type { Imps, StartRestore } from '../imps/imps/imp-service';
import type { SecretFiles } from '../network/broker/secrets/secret-files';
import type { EgressService } from '../network/egress/egress-service';
import { createNetworkService } from '../network/networks/network-service';
import { createApiAudit } from '../services/access/audit/api-audit';
import type { ApiAudit } from '../services/access/audit/api-audit';
import type { AccessTables } from '../services/access/storage/types';
import { readErrorCode } from '../surface/read-error-code';
import type { ArtifactService } from '../vm/storage/artifacts/types';
import { createStorageGc } from '../vm/storage/create-storage-gc';
import { trimImpLogs } from '../vm/storage/trim-imp-logs';
import type { ImpdStorage } from './create-impd-storage';
import type { ImpdDeps } from './impd-deps';

export { captureHooks } from '../imp-ops/checkpoints/checkpoint-service';

export function createImpdServices(
  config: Config,
  deps: Readonly<ImpdDeps>,
  work: Readonly<{
    capture: ReturnType<ImpdStorage['createCapture']>;
    creates: Readonly<{ startRestore: StartRestore }>;
  }>,
  parts: Readonly<{
    storage: Pick<ImpdStorage, 'storageGate' | 'diskBudget' | 'images' | 'readRetention'>;
    imps: Imps;
    artifacts: ArtifactService;
    egress: EgressService;
    secretFiles: SecretFiles;
    audit: ApiAudit;
  }>,
) {
  const db = deps.db;
  const storage = deps.storage;
  const freezer = deps.freezer === undefined ? {} : { freezer: deps.freezer };

  const checkpoints = createCheckpointService({
    config,
    db,
    imps: parts.imps,
    startRestore: work.creates.startRestore,
    captureCheckpoint: work.capture.forCheckpoints(parts.imps, parts.storage.diskBudget),
    artifacts: parts.artifacts,
    readRetention: parts.storage.readRetention,
    storage,
    diskBudget: parts.storage.diskBudget,
    ...freezer,
  });

  const templates = createTemplateService({
    config,
    db,
    imps: parts.imps,
    storage,
    findArtifacts: () => parts.artifacts,
    storageGate: parts.storage.storageGate,
    diskBudget: parts.storage.diskBudget,
    runImageEviction: parts.storage.images.runImageEviction,
    clock: { now: deps.clock.now },
    ...freezer,
  });

  const networks = createNetworkService({
    db,
    now: deps.clock.now,
    egress: parts.egress,
    imps: parts.imps,
  });

  const gc = createStorageGc({
    db,
    storage,
    storageGate: parts.storage.storageGate,
    secretFiles: parts.secretFiles,
  });

  const vmLogs = { trim: () => trimImpLogs({ db, storage }) };

  return { checkpoints, templates, networks, gc, vmLogs, audit: parts.audit };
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

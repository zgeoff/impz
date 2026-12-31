import { callerContract, legacyCallerContract, procedureOwners, publicParts } from '@impz/api';
import type { OperationRunner } from '@impz/durable';
import { implement } from '@orpc/server';
import type { Clock } from '@zgeoff/std';
import { createProcedureRegistry } from '../api/create-procedure-registry';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { Repeat } from '../api/run-image-op';
import type { PartAccess, SecretRef } from '../api/types';
import type { TrustBundle } from '../features/moves/trust/create-trust-bundle';
import type { ImpdMcpAuth } from '../identity/oauth/create-impd-mcp-auth';
import type { BackupService } from '../imp-ops/backup/backup-service';
import type { CheckpointService } from '../imp-ops/checkpoints/checkpoint-service';
import type { SetMoveSend } from '../imp-ops/moves/create-set-move-send';
import type { MoveService } from '../imp-ops/moves/move-service';
import type { ImageService } from '../impd/create-image-service';
import type { ImpCreates } from '../imps/imps/create-imp-creates';
import type { ImpService } from '../imps/imps/imp-service';
import type { BrokerService } from '../network/broker/broker-service';
import type { EgressService } from '../network/egress/egress-service';
import type { NetworkService } from '../network/networks/network-service';
import type { ImageRecord } from '../platform/db/image-record';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import type { LiveGuard } from '../platform/db/types';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import type { ExposureService } from '../platform/http/proxy/exposure-service';
import type { TokenStore } from '../services/access/auth/token-store';
import type { Access } from '../services/access/types';
import type { ForkGrantsReport } from '../services/secrets-and-grants/grants/types';
import type { SecretStore } from '../services/secrets-and-grants/types';
import type { StorageBackend } from '../vm/storage/storage-backend';
import { buildCallerImps } from './build-caller-imps';
import { createAuditRoutes } from './create-audit-routes';
import { createAuthRoutes } from './create-auth-routes';
import { createBackupRoutes } from './create-backup-routes';
import { createCheckpointRoutes } from './create-checkpoint-routes';
import { createHostRoutes } from './create-host-routes';
import { createIdentityRoutes } from './create-identity-routes';
import { createImageRoutes } from './create-image-routes';
import { createImpRoutes } from './create-imp-routes';
import { bindProcedures, createImplementer } from './create-implementer';
import type { RpcContext } from './create-implementer';
import { createMoveRoutes } from './create-move-routes';
import { createNetworkRoutes } from './create-network-routes';
import { createSecretRoutes } from './create-secret-routes';
import type { BuildContextRoute } from './images/build-context-route';

export interface RouterDeps {
  readonly apiParts: PartAccess;
  readonly access: Access;
  readonly db: ImpDatabase;
  readonly exposure: ExposureService;
  readonly imps: ImpService;
  readonly creates: Pick<ImpCreates, 'startCreate'>;
  readonly operations: Pick<OperationRunner<ImpTransaction>, 'readParked'>;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
  readonly images: ImageService;
  readonly buildContexts: Pick<BuildContextRoute, 'takeUpload'>;
  readonly checkpoints: CheckpointService;
  readonly templates: {
    readonly createTemplate: (
      source: ImpTarget,
      name: string,
      guard: LiveGuard,
    ) => Promise<ImageRecord>;
  };
  readonly broker: Pick<
    BrokerService,
    'listAudit' | 'listRefused' | 'readIdentityDocument' | 'stageIdentityKey'
  >;
  readonly secrets: SecretStore;
  readonly grantCopies: {
    readonly copyForkGrants: (
      trx: ImpTransaction,
      source: Readonly<ImpRecord>,
      fork: Readonly<ImpRecord>,
      mayGrant: (secret: SecretRef) => boolean,
    ) => Promise<ForkGrantsReport>;
  };
  readonly egress: Pick<EgressService, 'readPolicy' | 'setPolicy'>;
  readonly networks: NetworkService;
  readonly backups: BackupService | null;
  readonly moves: Omit<MoveService, 'peerCalls' | 'recover'> & SetMoveSend;
  readonly storage: Pick<StorageBackend, 'readWarnings'>;
  readonly now: () => number;
  readonly tokens: TokenStore;
  readonly imageKeepaliveMs: number;
  readonly imageKeepaliveRepeat?: Repeat;
  readonly oauth: Pick<ImpdMcpAuth, 'admin' | 'server'>;
  readonly hostId: string;
  readonly trust: TrustBundle;
}

export function createRouter(deps: RouterDeps) {
  const registry = createProcedureRegistry(
    publicParts,
    deps.apiParts.parts,
    procedureOwners,
    deps.apiParts.selection,
  );

  const os = createImplementer(deps, registry);
  const readFields = makeImpFieldReader(publicParts, deps.apiParts.parts, deps.clock);
  const views = buildCallerImps(deps, deps.apiParts.readViewImps, readFields);

  // the middleware is on each procedure already, and a router of `os` would add it again
  const legacy = implement(legacyCallerContract)
    .$context<RpcContext>()
    .router({
      imps: createImpRoutes(os, deps, views),
      checkpoints: createCheckpointRoutes(os, deps, views),
      moves: createMoveRoutes(os, deps, views.canReadImp),
      backups: createBackupRoutes(os, deps),
      images: createImageRoutes(os, deps),
      secrets: createSecretRoutes(os, deps),
      networks: createNetworkRoutes(os, deps),
      audit: createAuditRoutes(os, deps),
      identity: createIdentityRoutes(os, deps),
      auth: createAuthRoutes(os, deps),
      hosts: createHostRoutes(os, deps),
    });

  return bindProcedures(legacy, registry, callerContract, { deps, readView: views.readCallerImp });
}

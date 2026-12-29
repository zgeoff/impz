import { callerContract, legacyCallerContract, procedureOwners, publicParts } from '@impz/api';
import type { SystemInfo } from '@impz/api';
import type { OperationRunner } from '@impz/durable';
import { implement } from '@orpc/server';
import type { Clock } from '@zgeoff/std';
import { toExactOptional } from '@zgeoff/std';
import { createProcedureRegistry } from '../api/create-procedure-registry';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { PartAccess } from '../api/types';
import type { RamGovernor } from '../core/host-memory/ram-governor';
import { createEventRoutes } from '../features/events-and-operations/create-event-routes';
import { createOperationRoutes } from '../features/events-and-operations/create-operation-routes';
import type { TrustBundle } from '../features/moves/trust/create-trust-bundle';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import type { ImpdMcpAuth } from '../identity/oauth/create-impd-mcp-auth';
import type { BackupService } from '../imp-ops/backup/backup-service';
import type { CheckpointService } from '../imp-ops/checkpoints/checkpoint-service';
import type { SetMoveSend } from '../imp-ops/moves/create-set-move-send';
import type { MoveService } from '../imp-ops/moves/move-service';
import type { Repeat } from '../imps/images/build/run-image-op';
import type { ImageService } from '../imps/images/image-service';
import type { TemplateService } from '../imps/images/template-service';
import type { ImpCreates } from '../imps/imps/create-imp-creates';
import type { ImpService } from '../imps/imps/imp-service';
import type { BrokerService } from '../network/broker/broker-service';
import type { EgressService } from '../network/egress/egress-service';
import type { NetworkService } from '../network/networks/network-service';
import type { TailnetNamesStatus } from '../network/tailnet-names/tailnet-names';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import type { DatabaseCopyFile } from '../platform/db/write-database-copy';
import type { ExposureService } from '../platform/http/proxy/exposure-service';
import type { PublicRecordsLink } from '../platform/http/proxy/public-records-link';
import type { ApiAudit } from '../services/access/audit/api-audit';
import type { Revocations } from '../services/access/auth/revocations';
import type { TokenStore } from '../services/access/auth/token-store';
import { createTokenProcedures } from '../services/access/create-token-procedures';
import type { KsmHostStats } from '../vm/host/host-resources';
import type { ArtifactService } from '../vm/storage/artifacts/types';
import type { StorageGcService } from '../vm/storage/create-storage-gc';
import type { DiskBudget } from '../vm/storage/disk-budget';
import type { StorageBackend } from '../vm/storage/storage-backend';
import type { SystemFileInfo } from '../vm/storage/system-file-info';
import { buildCallerImps } from './build-caller-imps';
import { createAuditRoutes } from './create-audit-routes';
import { createAuthRoutes } from './create-auth-routes';
import { createBackupRoutes } from './create-backup-routes';
import { createCheckpointRoutes } from './create-checkpoint-routes';
import { createGrantRoutes } from './create-grant-routes';
import { createHostRoutes } from './create-host-routes';
import { createIdentityRoutes } from './create-identity-routes';
import { createImageRoutes } from './create-image-routes';
import { createImpRoutes } from './create-imp-routes';
import { bindProcedures, buildPartCaller, createImplementer } from './create-implementer';
import type { RpcContext } from './create-implementer';
import { createMoveRoutes } from './create-move-routes';
import { createNetworkRoutes } from './create-network-routes';
import { createSecretRoutes } from './create-secret-routes';
import { createServiceRoutes } from './create-service-routes';
import { createSessionRoutes } from './create-session-routes';
import { createSystemRoutes } from './create-system-routes';
import type { BuildContextRoute } from './images/build-context-route';
import type { SurfaceConfig } from './surface-config';

export interface RouterDeps {
  readonly apiParts: PartAccess;
  readonly revocations: Pick<Revocations, 'isRevoked'>;
  readonly db: ImpDatabase;
  readonly config: SurfaceConfig;
  readonly exposure: ExposureService;
  readonly writeDatabaseCopy: (name: string) => Promise<DatabaseCopyFile>;
  readonly imps: ImpService;
  readonly creates: Pick<ImpCreates, 'startCreate'>;
  readonly operations: Pick<
    OperationRunner<ImpTransaction>,
    'cancel' | 'readParked' | 'listParked' | 'failParked'
  >;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
  readonly images: ImageService;
  readonly artifacts: Pick<ArtifactService, 'checkFiles'>;
  readonly buildContexts: Pick<BuildContextRoute, 'takeUpload'>;
  readonly governor: RamGovernor;
  readonly checkpoints: CheckpointService;
  readonly templates: TemplateService;
  readonly broker: BrokerService;
  readonly egress: Pick<EgressService, 'readPolicy' | 'setPolicy' | 'isEnforced'>;
  readonly networks: NetworkService;
  readonly backups: BackupService | null;
  readonly moves: Omit<MoveService, 'peerCalls' | 'recover'> & SetMoveSend;
  readonly firecrackerVersion: string | null;
  readonly systemFiles: SystemFileInfo;
  readonly readKsmHostStats: (() => KsmHostStats | null | Promise<KsmHostStats | null>) | null;
  readonly readTailscale: () => Promise<TailscaleStatus>;
  readonly readHostInfo: () => Promise<NonNullable<SystemInfo['host']>>;
  readonly readTailnetNames: (() => TailnetNamesStatus) | null;
  readonly publicRecords: PublicRecordsLink;
  readonly storage: Pick<StorageBackend, 'kind' | 'readWarnings'>;
  readonly diskBudget: Pick<DiskBudget, 'readStatus' | 'withRoom'>;
  readonly gc: Pick<StorageGcService, 'runGc'>;
  readonly now: () => number;
  readonly audit: ApiAudit;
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

  const views = buildCallerImps(
    deps.imps,
    deps.apiParts.readViewImps,
    readFields && { read: readFields, buildPartCaller },
  );

  const events = createEventRoutes(deps, views.listCallerImps, (listed) =>
    readFields === null ? Promise.resolve(listed) : readFields(listed, [], null),
  );

  const operations = createOperationRoutes(deps);

  // the middleware is on each procedure already, and a router of `os` would add it again
  const legacy = implement(legacyCallerContract)
    .$context<RpcContext>()
    .router({
      imps: createImpRoutes(os, deps, views),
      operations: {
        get: os.operations.get.handler(operations.read),
        list: os.operations.list.handler(operations.list),
        wait: os.operations.wait.handler(operations.wait),
        cancel: os.operations.cancel.handler(operations.cancel),
      },
      checkpoints: createCheckpointRoutes(os, deps, views),
      moves: createMoveRoutes(os, deps, views.canReadImp),
      backups: createBackupRoutes(os, deps),
      images: createImageRoutes(os, deps),
      sessions: createSessionRoutes(os, deps),
      services: createServiceRoutes(os, deps),
      secrets: createSecretRoutes(os, deps),
      networks: createNetworkRoutes(os, deps),
      grants: createGrantRoutes(os, deps),
      audit: createAuditRoutes(os, deps),
      events: {
        stream: os.events.stream.handler(events.stream),
        list: os.events.list.handler(events.list),
      },
      system: createSystemRoutes(os, deps),
      identity: createIdentityRoutes(os, deps),
      auth: createAuthRoutes(os, deps),
      tokens: bindTokenProcedures(
        os.tokens,
        createTokenProcedures({
          tokens: deps.tokens,
          applyGrants: () => deps.broker.applyGrants(),
          readCredential: deps.apiParts.readCredential,
          now: deps.now,
        }),
      ),
      hosts: createHostRoutes(os, deps),
    });

  return bindProcedures(legacy, registry, callerContract, { deps, readView: views.readCallerImp });
}

function bindTokenProcedures(
  os: ReturnType<typeof createImplementer>['tokens'],
  tokens: ReturnType<typeof createTokenProcedures>,
) {
  return {
    list: os.list.handler((call) => tokens.list(call.context)),
    create: os.create.handler((call) => tokens.create(toExactOptional(call.input), call.context)),
    update: os.update.handler((call) => tokens.update(toExactOptional(call.input), call.context)),
    remove: os.remove.handler((call) => tokens.remove(call.input, call.context)),
    addKey: os.addKey.handler((call) => tokens.addKey(call.input, call.context)),
    removeKey: os.removeKey.handler((call) => tokens.removeKey(call.input, call.context)),
    whoami: os.whoami.handler((call) => tokens.whoami(call.context)),
  };
}

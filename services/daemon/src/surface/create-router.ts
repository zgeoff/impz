import {
  ImpSchema,
  callerContract,
  legacyCallerContract,
  procedureOwners,
  publicParts,
} from '@impz/api';
import type { SystemInfo } from '@impz/api';
import type { OperationRunner } from '@impz/durable';
import { implement } from '@orpc/server';
import type { Clock } from '@zgeoff/std';
import { createProcedureRegistry } from '../api/create-procedure-registry';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { PartAccess } from '../api/types';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import { toLeaseSummary } from '../identity/auth/require-lease-holder';
import type { TokenStore } from '../identity/auth/token-store';
import type { ImpdMcpAuth } from '../identity/oauth/create-impd-mcp-auth';
import type { TrustBundle } from '../identity/trust/create-trust-bundle';
import type { BackupService } from '../imp-ops/backup/backup-service';
import type { CheckpointService } from '../imp-ops/checkpoints/checkpoint-service';
import type { RamGovernor } from '../imp-ops/governor/ram-governor';
import type { SetMoveSend } from '../imp-ops/moves/create-set-move-send';
import type { MoveService } from '../imp-ops/moves/move-service';
import type { Repeat } from '../imps/images/build/run-image-op';
import type { ImageService } from '../imps/images/image-service';
import type { TemplateService } from '../imps/images/template-service';
import type { ImpCreates } from '../imps/imps/create-imp-creates';
import type { ImpService } from '../imps/imps/imp-service';
import type { BrokerService } from '../network/broker/broker-service';
import type { EgressService } from '../network/egress/egress-service';
import type { DnsTokenStatus } from '../network/https/dns/dns-token';
import type { ExposureService } from '../network/https/exposure-service';
import type { PublicRecordsLink } from '../network/https/public-records-link';
import type { NetworkService } from '../network/networks/network-service';
import type { TailnetNamesStatus } from '../network/tailnet-names/tailnet-names';
import type { ApiAudit } from '../platform/audit/api-audit';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import type { DatabaseCopyFile } from '../platform/db/write-database-copy';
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
import { createEventRoutes } from './create-event-routes';
import { createExecRoutes } from './create-exec-routes';
import { createFileRoutes } from './create-file-routes';
import { createGrantRoutes } from './create-grant-routes';
import { createHostRoutes } from './create-host-routes';
import { createIdentityRoutes } from './create-identity-routes';
import { createImageRoutes } from './create-image-routes';
import { createImpRoutes } from './create-imp-routes';
import { bindProcedures, createImplementer } from './create-implementer';
import type { RpcContext } from './create-implementer';
import { createLeaseRoutes } from './create-lease-routes';
import { createMoveRoutes } from './create-move-routes';
import { createNetworkRoutes } from './create-network-routes';
import { createOperationRoutes } from './create-operation-routes';
import { createSecretRoutes } from './create-secret-routes';
import { createServiceRoutes } from './create-service-routes';
import { createSessionRoutes } from './create-session-routes';
import { createSystemRoutes } from './create-system-routes';
import { createTokenRoutes } from './create-token-routes';
import type { ExecTickets } from './exec/exec-tickets';
import type { BuildContextRoute } from './images/build-context-route';
import type { SurfaceConfig } from './surface-config';

export interface RouterDeps {
  readonly apiParts: PartAccess;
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
  readonly checkDnsToken: (() => Promise<DnsTokenStatus>) | null;
  readonly execTickets: ExecTickets;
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
  const os = createImplementer(deps);

  const readFields = makeImpFieldReader(
    { ...publicParts, leases: { impFields: { leases: ImpSchema.shape.leases } } },
    [
      ...deps.apiParts.parts,
      {
        name: 'leases',
        impFields: {
          names: ['leases'],
          read: async (imps, caller) => {
            const rows = await deps.imps.readLeases(imps.map((imp) => imp.id));

            const viewer = { principal: caller.principal, nowMs: deps.now() };

            return new Map(
              imps.map((imp) => [
                imp.id,
                {
                  leases: toLeaseSummary(viewer, imp.name, rows.get(imp.id) ?? []),
                },
              ]),
            );
          },
        },
      },
    ],
    deps.clock,
  );

  const views = buildCallerImps(deps.imps, deps.apiParts.readViewImps, readFields);

  // the middleware is on each procedure already, and a router of `os` would add it again
  const legacy = implement(legacyCallerContract)
    .$context<RpcContext>()
    .router({
      imps: createImpRoutes(os, deps, views),
      operations: createOperationRoutes(os, deps),
      leases: createLeaseRoutes(os, deps),
      checkpoints: createCheckpointRoutes(os, deps, views),
      moves: createMoveRoutes(os, deps, views.canReadImp),
      backups: createBackupRoutes(os, deps),
      images: createImageRoutes(os, deps),
      exec: createExecRoutes(os, deps),
      sessions: createSessionRoutes(os, deps),
      services: createServiceRoutes(os, deps),
      files: createFileRoutes(os, deps),
      secrets: createSecretRoutes(os, deps),
      networks: createNetworkRoutes(os, deps),
      grants: createGrantRoutes(os, deps),
      audit: createAuditRoutes(os, deps),
      events: createEventRoutes(os, deps, views),
      system: createSystemRoutes(os, deps),
      identity: createIdentityRoutes(os, deps),
      auth: createAuthRoutes(os, deps),
      tokens: createTokenRoutes(os, deps),
      hosts: createHostRoutes(os, deps),
    });

  const registry = createProcedureRegistry(
    publicParts,
    deps.apiParts.parts,
    procedureOwners,
    deps.apiParts.selection,
  );

  return bindProcedures(legacy, registry, callerContract, { deps, readView: views.readCallerImp });
}

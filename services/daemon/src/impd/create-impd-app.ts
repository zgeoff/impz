import type { PartAccess } from '../api/types';
import type { Config } from '../config';
import { GENERATED_NAME_PREFIX } from '../core/create/constants';
import { createFitReader } from '../core/fits/create-fit-reader';
import type { ClaimToken } from '../core/write-imp/claim';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import { BUILD_KEEPALIVE_MS } from '../imps/images/build/run-image-op';
import type { Imps } from '../imps/imps/imp-service';
import type { BrokerService } from '../network/broker/broker-service';
import type { EgressService } from '../network/egress/egress-service';
import type { ImpRightsWriter } from '../platform/db/imp-rights-writer';
import type { ImpRecord } from '../platform/db/list-imps';
import { writeDatabaseCopy } from '../platform/db/write-database-copy';
import { createExposureService } from '../platform/http/proxy/exposure-service';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { CallerSources } from '../services/access/auth/types';
import { createApp } from '../surface/create-app';
import type { AppDeps } from '../surface/create-app';
import { createBuildContextRoute } from '../surface/images/build-context-route';
import { readHostInfo } from '../surface/read-host-info';
import type { HostResources } from '../vm/host/host-resources';
import { readColdVMFit } from '../vm/runtime/read-cold-vm-fit';
import { UNKNOWN_VERSION } from '../vm/sleep/vm-identity';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import { createFitAnswer } from './create-fit-answer';
import type { FitChecks } from './create-fit-checks';
import type { ImpdServices } from './create-impd-services';
import type { ImpdStorage } from './create-impd-storage';
import { createAccess } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import type { ImpdAccess } from './load-impd-access';
import { resolveImpBoundaries } from './resolve-imp-boundaries';

export interface ImpdAppParts {
  readonly apiParts: PartAccess;
  readonly writeImpRights: ImpRightsWriter;
  readonly storage: Pick<ImpdStorage, 'images' | 'diskBudget'>;
  readonly access: ImpdAccess;
  readonly services: ImpdServices;
  readonly imps: Imps;
  readonly readBuilderRemovalToken: (imp: ImpRecord) => ClaimToken | undefined;
  readonly artifacts: AppDeps['artifacts'];
  readonly governor: AppDeps['governor'];
  readonly fitChecks: Pick<FitChecks, 'others'>;
  readonly broker: BrokerService;
  readonly egress: EgressService;
  readonly identity: HostIdentity;
  readonly peers: AppDeps['peers'];
  readonly tailnet: CallerSources['tailnet'];
  readonly backups: AppDeps['backups'];
  readonly governed: Pick<AppDeps, 'creates' | 'operations'>;
  readonly moves: AppDeps['moves'];
  readonly publicRecords: AppDeps['publicRecords'];
  readonly readTailscale: () => Promise<TailscaleStatus>;
  readonly readTailnetNames: AppDeps['readTailnetNames'];
  readonly host: Pick<HostResources, 'readKernel' | 'readCpuInfo' | 'hugePages' | 'ksm'>;
  readonly isReady: () => boolean;
  readonly hostId: string;
  readonly keepaliveMs?: number;
}

export function createImpdApp(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<ImpdAppParts>,
) {
  const now = deps.clock.now;
  const keepaliveMs = parts.keepaliveMs ?? BUILD_KEEPALIVE_MS;
  const probes = resolveImpBoundaries(deps.imps ?? {}, now, deps.runCommand);

  const access = createAccess({
    db: deps.db,
    sources: {
      tokens: parts.access.tokens,
      rootToken: deps.rootToken,
      now,
      tailnet: parts.tailnet,
    },
    revocations: parts.access.revocations,
    audit: parts.services.audit,
    readCredential: parts.apiParts.readCredential,
    imps: parts.imps,
    readImp: parts.imps.readImpRecordByRef,
    readSecretGeneration: parts.broker.readSecretGeneration,
    readImage: parts.storage.images.readImage,
  });

  return createApp({
    access,
    apiParts: parts.apiParts,
    config,
    db: deps.db,
    exposure: createExposureService({
      db: deps.db,
      writeImpRights: parts.writeImpRights,
      now,
      https: config.https,
      updateRecords: parts.publicRecords.update,
    }),
    writeDatabaseCopy: (name) =>
      writeDatabaseCopy(deps.db, {
        diskBudget: parts.storage.diskBudget,
        dataDir: config.dataDir,
        name,
        now,
      }),
    rootToken: deps.rootToken,
    clock: deps.clock,
    tokens: parts.access.tokens,
    oauth: parts.access.oauth,
    peers: parts.peers,
    imps: {
      ...parts.imps,
      destroyImp: (target, options = {}) => {
        const builder =
          target.kind === 'resolved' &&
          options.builder?.id === target.imp.id &&
          target.caller !== undefined
            ? parts.readBuilderRemovalToken(options.builder)
            : undefined;

        return parts.imps.destroyImp(target, {
          ...options,
          ...(builder !== undefined && { token: builder }),
        });
      },
    },
    creates: parts.governed.creates,
    operations: parts.governed.operations,
    images: parts.storage.images,
    artifacts: parts.artifacts,
    governor: parts.governor,
    readFit: createFitAnswer({
      db: deps.db,
      defaultMemoryMib: config.defaultMemoryMib,
      parts: parts.apiParts.parts,
      checks: parts.fitChecks.others,
      readImage: parts.storage.images.resolveCallerImage,
      readFit: createFitReader({
        budgetMib: config.ramBudgetMib,
        readMemoryUse: parts.governor.readUsage,
        readMemoryFit: (ask) => {
          // a create picks a name for an imp that has none, and a priority pattern can match it
          const name = ask.name ?? `${GENERATED_NAME_PREFIX}new`;

          return readColdVMFit(
            { ...probes, config, readFit: parts.governor.readFit },
            { ...ask, name },
          );
        },
        readDiskStatus: parts.storage.diskBudget.readStatus,
      }),
    }),
    readKsmHostStats: parts.host.ksm?.readHostStats ?? null,
    checkpoints: parts.services.checkpoints,
    templates: parts.services.templates,
    backups: parts.backups,
    broker: parts.broker,
    egress: parts.egress,
    networks: parts.services.networks,
    firecrackerVersion:
      parts.identity.firecrackerVersion === UNKNOWN_VERSION
        ? null
        : parts.identity.firecrackerVersion,
    systemFiles: deps.systemFiles.info,
    storage: deps.storage,
    diskBudget: parts.storage.diskBudget,
    gc: parts.services.gc,
    readTailscale: parts.readTailscale,
    readTailnetNames: parts.readTailnetNames,
    publicRecords: parts.publicRecords,
    isReady: parts.isReady,
    hostId: parts.hostId,
    trust: parts.access.trust,
    now,
    ...(deps.logRpcFailure !== undefined && { logRpcFailure: deps.logRpcFailure }),
    buildContexts: createBuildContextRoute({
      access,
      config,
      images: parts.storage.images,
      diskBudget: parts.storage.diskBudget,
      audit: parts.services.audit,
      now,
      startTimer:
        deps.buildUploadTimer ??
        ((fire, durationMs) => startRealTimer(fire, durationMs, { isUnref: true })),
    }),
    imageKeepaliveMs: keepaliveMs,
    ...(deps.keepaliveRepeat !== undefined && { imageKeepaliveRepeat: deps.keepaliveRepeat }),
    moves: parts.moves,
    readHostInfo: () =>
      readHostInfo({
        isHugePages: config.hugePages !== null,
        host: parts.host,
        readBootTemplateCount: parts.imps.bootTemplates?.readReadyCount ?? null,
      }),
  });
}

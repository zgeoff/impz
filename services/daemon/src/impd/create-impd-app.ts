import type { PartAccess } from '../api/types';
import type { Config } from '../config';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import { BUILD_KEEPALIVE_MS } from '../imps/images/build/run-image-op';
import type { Imps } from '../imps/imps/imp-service';
import type { BrokerService } from '../network/broker/broker-service';
import type { EgressService } from '../network/egress/egress-service';
import { createExposureService } from '../network/https/exposure-service';
import { writeDatabaseCopy } from '../platform/db/write-database-copy';
import { startRealTimer } from '../platform/process/start-real-timer';
import { createApp } from '../surface/create-app';
import type { AppDeps } from '../surface/create-app';
import { createBuildContextRoute } from '../surface/images/build-context-route';
import { readHostInfo } from '../surface/read-host-info';
import type { HostResources } from '../vm/host/host-resources';
import { UNKNOWN_VERSION } from '../vm/sleep/vm-identity';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import type { ImpdServices } from './create-impd-services';
import type { ImpdStorage } from './create-impd-storage';
import type { createParts } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import type { ImpdAccess } from './load-impd-access';

export interface ImpdAppParts {
  readonly apiParts: PartAccess;
  readonly registerCommands: ReturnType<typeof createParts>['registerCommands'];
  readonly storage: Pick<ImpdStorage, 'images' | 'diskBudget'>;
  readonly access: ImpdAccess;
  readonly services: ImpdServices;
  readonly imps: Imps;
  readonly artifacts: AppDeps['artifacts'];
  readonly governor: AppDeps['governor'];
  readonly broker: BrokerService;
  readonly egress: EgressService;
  readonly identity: HostIdentity;
  readonly peers: AppDeps['peers'];
  readonly tailnet: AppDeps['tailnet'];
  readonly backups: AppDeps['backups'];
  readonly governed: Pick<AppDeps, 'creates' | 'operations'>;
  readonly moves: AppDeps['moves'];
  readonly publicRecords: AppDeps['publicRecords'];
  readonly checkDnsToken: AppDeps['checkDnsToken'];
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

  const apiParts = {
    ...parts.apiParts,
    parts: parts.registerCommands({
      imps: parts.imps,
      tokens: parts.access.tokens,
      revocations: parts.access.revocations,
      audit: parts.services.audit,
      now,
    }),
  };

  const api = createApp({
    apiParts,
    config,
    db: deps.db,
    exposure: createExposureService({
      db: deps.db,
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
    revocations: parts.access.revocations,
    oauth: parts.access.oauth,
    peers: parts.peers,
    tailnet: parts.tailnet,
    imps: parts.imps,
    creates: parts.governed.creates,
    operations: parts.governed.operations,
    images: parts.storage.images,
    artifacts: parts.artifacts,
    governor: parts.governor,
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
    checkDnsToken: parts.checkDnsToken,
    isReady: parts.isReady,
    hostId: parts.hostId,
    trust: parts.access.trust,
    now,
    ...(deps.logRpcFailure !== undefined && { logRpcFailure: deps.logRpcFailure }),
    audit: parts.services.audit,
    buildContexts: createBuildContextRoute({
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

  return { ...api, apiParts };
}

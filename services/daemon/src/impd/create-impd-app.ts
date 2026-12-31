import { BUILD_KEEPALIVE_MS } from '../api/run-image-op';
import type { PartAccess } from '../api/types';
import type { Config } from '../config';
import type { ClaimToken } from '../core/write-imp/claim';
import type { Imps } from '../imps/imps/imp-service';
import type { EgressService } from '../network/egress/egress-service';
import type { ImpRightsWriter } from '../platform/db/imp-rights-writer';
import type { ImpRecord } from '../platform/db/list-imps';
import { createExposureService } from '../platform/http/proxy/exposure-service';
import type { PublicRecordsLink } from '../platform/http/proxy/public-records-link';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { CallerSources } from '../services/access/auth/types';
import { readSecretGeneration } from '../services/secrets-and-grants/storage/read-secret';
import type { SecretTables } from '../services/secrets-and-grants/storage/types';
import { createApp } from '../surface/create-app';
import type { AppDeps } from '../surface/create-app';
import { createBuildContextRoute } from '../surface/images/build-context-route';
import type { ImpdServices } from './create-impd-services';
import type { ImpdStorage } from './create-impd-storage';
import { createAccess } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import type { ImpdAccess } from './load-impd-access';

export interface ImpdAppParts {
  readonly apiParts: PartAccess;
  readonly writeImpRights: ImpRightsWriter;
  readonly storage: Pick<ImpdStorage, 'images' | 'diskBudget'>;
  readonly access: ImpdAccess;
  readonly services: ImpdServices;
  readonly imps: Imps;
  readonly readBuilderRemovalToken: (imp: ImpRecord) => ClaimToken | undefined;
  readonly broker: AppDeps['broker'];
  readonly secrets: AppDeps['secrets'];
  readonly grantCopies: AppDeps['grantCopies'];
  readonly secretTables: SecretTables;
  readonly egress: EgressService;
  readonly peers: AppDeps['peers'];
  readonly tailnet: CallerSources['tailnet'];
  readonly backups: AppDeps['backups'];
  readonly governed: Pick<AppDeps, 'creates' | 'operations'>;
  readonly moves: AppDeps['moves'];
  readonly publicRecords: Pick<PublicRecordsLink, 'update'>;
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
    readSecretGeneration: async (name) => {
      const generation = await readSecretGeneration(parts.secretTables, name);

      return generation ?? null;
    },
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
    checkpoints: parts.services.checkpoints,
    templates: parts.services.templates,
    backups: parts.backups,
    broker: parts.broker,
    secrets: parts.secrets,
    grantCopies: parts.grantCopies,
    egress: parts.egress,
    networks: parts.services.networks,
    storage: deps.storage,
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
  });
}

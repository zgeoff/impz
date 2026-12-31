import packageJson from '../../package.json' with { type: 'json' };
import { BUILD_KEEPALIVE_MS } from '../api/run-image-op';
import type { PartAccess } from '../api/types';
import type { Config } from '../config';
import type { ClaimToken } from '../core/write-imp/claim';
import type { Imps } from '../imps/imps/imp-service';
import type { ImpRightsWriter } from '../platform/db/imp-rights-writer';
import type { ImpRecord } from '../platform/db/list-imps';
import { createExposureService } from '../platform/http/proxy/exposure-service';
import type { PublicRecordsLink } from '../platform/http/proxy/public-records-link';
import type { CallerSources } from '../services/access/auth/types';
import type { EgressService } from '../services/network-policy/egress-service';
import { readSecretGeneration } from '../services/secrets-and-grants/storage/read-secret';
import type { SecretTables } from '../services/secrets-and-grants/storage/types';
import { createApp } from '../surface/create-app';
import type { AppDeps } from '../surface/create-app';
import type { ImpdServices } from './create-impd-services';
import type { ImpdStorage } from './create-impd-storage';
import { createAccess, createMcpEndpoint } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import type { ImpdAccess } from './load-impd-access';

export interface ImpdAppParts {
  readonly apiParts: PartAccess;
  readonly writeImpRights: ImpRightsWriter;
  readonly storage: Pick<ImpdStorage, 'images'>;
  readonly access: ImpdAccess;
  readonly trust: AppDeps['trust'];
  readonly services: ImpdServices;
  readonly imps: Imps;
  readonly readBuilderRemovalToken: (imp: ImpRecord) => ClaimToken | undefined;
  readonly broker: AppDeps['broker'];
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
      waysIn: [parts.access.dashboardSessions.wayIn],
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
    db: deps.db,
    exposure: createExposureService({
      db: deps.db,
      writeImpRights: parts.writeImpRights,
      now,
      https: config.https,
      updateRecords: parts.publicRecords.update,
    }),
    publicOrigin: parts.access.oauth.server?.issuer ?? null,
    createMcpEndpoint: (endpoint) =>
      createMcpEndpoint({ ...endpoint, clock: deps.clock, version: packageJson.version }),
    clock: deps.clock,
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
    forkImp: parts.services.forkImp,
    templates: parts.services.templates,
    backups: parts.backups,
    broker: parts.broker,
    grantCopies: parts.grantCopies,
    egress: parts.egress,
    networks: parts.services.networks,
    storage: deps.storage,
    isReady: parts.isReady,
    hostId: parts.hostId,
    trust: parts.trust,
    now,
    ...(deps.logRpcFailure !== undefined && { logRpcFailure: deps.logRpcFailure }),
    imageKeepaliveMs: keepaliveMs,
    ...(deps.keepaliveRepeat !== undefined && { imageKeepaliveRepeat: deps.keepaliveRepeat }),
    moves: parts.moves,
  });
}

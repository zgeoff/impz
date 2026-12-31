import type { PartAccess } from '../api/types';
import type { ClaimToken } from '../core/write-imp/claim';
import type { Imps } from '../imps/imps/imp-service';
import type { ImpRecord } from '../platform/db/list-imps';
import type { CallerSources } from '../services/access/auth/types';
import type { NetworkService } from '../services/network-policy/network-service';
import { readSecretGeneration } from '../services/secrets-and-grants/storage/read-secret';
import type { SecretTables } from '../services/secrets-and-grants/storage/types';
import { createApp } from '../surface/create-app';
import type { AppDeps } from '../surface/create-app';
import type { ImpdServices } from './create-impd-services';
import type { ImpdStorage } from './create-impd-storage';
import { createAccess } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import type { ImpdAccess } from './load-impd-access';

export interface ImpdAppParts {
  readonly apiParts: PartAccess;
  readonly storage: Pick<ImpdStorage, 'images'>;
  readonly access: ImpdAccess;
  readonly services: ImpdServices;
  readonly imps: Imps;
  readonly readBuilderRemovalToken: (imp: ImpRecord) => ClaimToken | undefined;
  readonly broker: AppDeps['broker'];
  readonly secretTables: SecretTables;
  readonly networks: NetworkService;
  readonly peers: AppDeps['peers'];
  readonly tailnet: CallerSources['tailnet'];
  readonly governed: Pick<AppDeps, 'creates' | 'operations'>;
  readonly moves: AppDeps['moves'];
  readonly isReady: () => boolean;
  readonly hostId: string;
}

export function createImpdApp(deps: Readonly<ImpdDeps>, parts: Readonly<ImpdAppParts>) {
  const now = deps.clock.now;

  const access = createAccess({
    db: deps.db,
    sources: {
      tokens: parts.access.tokens,
      waysIn: [parts.access.dashboardSessions.wayIn, parts.access.oauthWayIn],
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
    broker: parts.broker,
    networks: parts.networks,
    storage: deps.storage,
    isReady: parts.isReady,
    hostId: parts.hostId,
    now,
    ...(deps.logRpcFailure !== undefined && { logRpcFailure: deps.logRpcFailure }),
    moves: parts.moves,
  });
}

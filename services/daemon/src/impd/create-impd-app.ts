import type { PartAccess } from '../api/types';
import type { Imps } from '../imps/imps/imp-service';
import type { CallerSources } from '../services/access/auth/types';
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
  readonly secretTables: SecretTables;
  readonly peers: AppDeps['peers'];
  readonly tailnet: CallerSources['tailnet'];
  readonly isReady: () => boolean;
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
    clock: deps.clock,
    peers: parts.peers,
    imps: parts.imps,
    storage: deps.storage,
    isReady: parts.isReady,
    now,
    ...(deps.logRpcFailure !== undefined && { logRpcFailure: deps.logRpcFailure }),
  });
}

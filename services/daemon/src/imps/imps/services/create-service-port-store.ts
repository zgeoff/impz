import { formatImpRef } from '@impz/api';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../../platform/db/read-imp-by-target';
import { requireLiveCredential } from '../../../platform/db/require-live-credential';
import { toImpAttributes } from '../../../platform/db/to-imp-attributes';
import { updateServicePort } from '../../../platform/db/update-service-port';
import {
  buildMovingError,
  buildNotFoundError,
} from '../../../platform/errors/build-not-found-error';
import { requireAllowed } from '../../../platform/principal/require-allowed';
import type { ImpHttpsConfig } from '../../imps-config';
import { requireFreeName } from '../require-free-name';

interface ServicePortsDeps {
  readonly db: ImpDatabase;
  readonly https: ImpHttpsConfig | null;
  readonly now: () => number;
}

export interface ServicePortStore {
  // Gives the service an address that leads to the port, and returns the call that puts back the
  // port it had. Refuses a caller who may not manage the imp, and an address that is taken or too
  // long.
  readonly setPort: (
    target: ImpTarget,
    service: string,
    port: number,
  ) => Promise<() => Promise<void>>;

  // Takes the service's address away, and returns whether it had one.
  readonly removePort: (target: ImpTarget, service: string) => Promise<boolean>;
}

export function createServicePortStore(deps: ServicePortsDeps): ServicePortStore {
  return {
    setPort: async (target, service, port) => {
      const imp = await readImpByTarget(deps.db, target);

      if (imp === undefined) {
        throw buildNotFoundError('imp', formatImpTarget(target));
      }

      const caller = target.caller;

      const changed = await updateServicePort(
        deps.db,
        imp.id,
        { service, port },
        async (trx, current) => {
          const live =
            caller === undefined ? undefined : await requireLiveCredential(trx, caller, deps.now());

          requireAllowed(live, 'manage', {
            on: 'imps',
            imps: [toImpAttributes(current)],
            becomes: null,
          });

          requireFreeName(deps.https, current.name, current.project, { [service]: port });
        },
      );

      if (changed === null) {
        throw buildMovingError(formatImpRef(imp));
      }

      return async () => {
        await updateServicePort(deps.db, imp.id, { service, port: changed.previous });
      };
    },
    removePort: async (target, service) => {
      const imp = await readImpByTarget(deps.db, target);

      const changed =
        imp === undefined
          ? null
          : await updateServicePort(deps.db, imp.id, { service, port: null });

      return (changed?.previous ?? null) !== null;
    },
  };
}

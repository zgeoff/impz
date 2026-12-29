import type { ImpTurns } from '../../../core/turns/create-imp-turns';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { readImpByTarget } from '../../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../../platform/db/read-imp-by-target';
import { toImpAttributes } from '../../../platform/db/to-imp-attributes';
import { updateServicePort } from '../../../platform/db/update-service-port';
import { isImpdError } from '../../../platform/errors/impd-error';
import { buildKeyedMutex } from '../../../platform/process/keyed-mutex';
import { requireAllowed } from '../../../services/access/principal/require-allowed';
import type { ImpHttpsConfig } from '../../imps-config';
import { requireFreeName } from '../require-free-name';

interface ServicePortsDeps {
  readonly db: ImpDatabase;
  readonly https: ImpHttpsConfig | null;
  readonly withImp: ImpTurns['withImp'];
}

interface ServicePort {
  readonly service: string;
  readonly port: number;
}

export interface ServicePortStore {
  // Gives the service an address that leads to the port, then runs the add, and puts back the port
  // it had when the add fails. Refuses a caller who may not manage the imp, and an address that is
  // taken or too long, before the add runs.
  readonly runAdd: (
    target: ImpTarget,
    claim: ServicePort,
    add: () => Promise<void>,
  ) => Promise<void>;

  // Runs the remove, then takes the service's address away. A service the guest no longer has
  // counts as removed when it still had an address.
  readonly runRemove: (
    target: ImpTarget,
    service: string,
    remove: () => Promise<void>,
  ) => Promise<void>;
}

export function createServicePortStore(deps: ServicePortsDeps): ServicePortStore {
  // One change of an imp's ports at a time, from the claim to the guest's answer, so a failed add
  // never undoes the port of another one. The imp's turn can't cover it: the add may wake the imp.
  const mutex = buildKeyedMutex();

  const claimPort = (target: ImpTarget, claim: ServicePort): Promise<number | null> =>
    deps.withImp(target, (imp, live) => {
      requireAllowed(live, 'manage', {
        on: 'imps',
        imps: [toImpAttributes(imp)],
        becomes: null,
      });

      requireFreeName(deps.https, imp.name, imp.project, { [claim.service]: claim.port });

      return updateServicePort(deps.db, imp.id, claim);
    });

  return {
    runAdd: async (target, claim, add) => {
      const found = await readImpByTarget(deps.db, target);

      await mutex.runExclusive(found?.id ?? '', async () => {
        const previous = await claimPort(target, claim);

        try {
          await add();
        } catch (error) {
          if (found !== undefined) {
            await updateServicePort(deps.db, found.id, { service: claim.service, port: previous });
          }

          throw error;
        }
      });
    },
    runRemove: async (target, service, remove) => {
      const found = await readImpByTarget(deps.db, target);

      if (found === undefined) {
        await remove();

        return;
      }

      await mutex.runExclusive(found.id, async () => {
        try {
          await remove();
        } catch (error) {
          const isGone = isImpdError(error, 'NOT_FOUND');

          if (isGone && (await removeServicePort(deps.db, found.id, service)) !== null) {
            return;
          }

          throw error;
        }

        await removeServicePort(deps.db, found.id, service);
      });
    },
  };
}

function removeServicePort(db: ImpDatabase, id: string, service: string): Promise<number | null> {
  return updateServicePort(db, id, { service, port: null });
}

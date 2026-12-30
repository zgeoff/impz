import { appendImpChange } from '../../platform/db/append-imp-change';
import { captureImpBefore } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import { requireFreeHostLabel } from '../../platform/db/require-free-host-label';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import { toImpRecord } from '../../platform/db/to-imp-record';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';

interface ServicePortChange {
  readonly service: string;

  // null takes the service's address away
  readonly port: number | null;
}

// Sets the port a service's own address leads to, and returns the port it had, null for none. The
// check of the address runs in the transaction of the write. An imp that is gone has no port.
export function seedServicePort(
  db: ImpDatabase,
  id: string,
  change: Readonly<ServicePortChange>,
): Promise<number | null> {
  return withImpTransaction(db, async (trx, at) => {
    const current = await trx
      .selectFrom('imps')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();

    if (current === undefined) {
      return null;
    }

    const imp = toImpRecord(current);

    const held = new Map(Object.entries(imp.servicePorts));

    const previous = held.get(change.service) ?? null;

    if (previous === change.port) {
      return previous;
    }

    if (change.port === null) {
      held.delete(change.service);
    } else {
      held.set(change.service, change.port);
    }

    const servicePorts: ServicePorts = Object.fromEntries(held);

    if (change.port !== null) {
      await requireFreeHostLabel(trx, { ...imp, servicePorts });
    }

    await captureImpBefore(trx, id);

    const row = await trx
      .updateTable('imps')
      .set({ service_ports: JSON.stringify(servicePorts) })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await appendImpChange(trx, at, toImpRecord(row), { reason: 'updated' });

    return previous;
  });
}

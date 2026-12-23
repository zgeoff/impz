import { appendImpChange } from './append-imp-change';
import type { ImpRecord } from './list-imps';
import type { ImpDatabase, ImpQueries } from './open-database';
import { requireFreeHostLabel } from './require-free-host-label';
import type { ServicePorts } from './service-ports-schema';
import { toImpRecord } from './to-imp-record';
import { withImpTransaction } from './with-imp-transaction';

interface ServicePortChange {
  readonly service: string;

  // null takes the service's address away
  readonly port: number | null;
}

// Sets the port a service's own address leads to, and returns the port it had. The caller's check
// reads the imp as it is now, in the transaction of the write. Returns null, with nothing changed,
// when the imp is gone or moves between hosts.
export function updateServicePort(
  db: ImpDatabase,
  id: string,
  change: Readonly<ServicePortChange>,
  check?: (trx: ImpQueries, imp: ImpRecord) => Promise<void>,
): Promise<{ readonly previous: number | null } | null> {
  return withImpTransaction(db, async (trx, at) => {
    const current = await trx
      .selectFrom('imps')
      .selectAll()
      .where('id', '=', id)
      .where('move_state', 'is', null)
      .executeTakeFirst();

    if (current === undefined) {
      return null;
    }

    const imp = toImpRecord(current);

    await check?.(trx, imp);

    const previous = imp.servicePorts[change.service] ?? null;

    if (previous === change.port) {
      return { previous };
    }

    const servicePorts = buildChangedPorts(imp.servicePorts, change);

    if (change.port !== null) {
      await requireFreeHostLabel(trx, { ...imp, servicePorts });
    }

    const row = await trx
      .updateTable('imps')
      .set({ service_ports: JSON.stringify(servicePorts) })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await appendImpChange(trx, at, toImpRecord(row), { reason: 'updated' });

    return { previous };
  });
}

function buildChangedPorts(held: ServicePorts, change: Readonly<ServicePortChange>): ServicePorts {
  const others = Object.entries(held).filter(([service]) => service !== change.service);
  const added = change.port === null ? [] : [[change.service, change.port] as const];

  return Object.fromEntries([...others, ...added]);
}

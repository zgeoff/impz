import { formatHostLabel } from '@impz/api';
import { appendImpChange } from './append-imp-change';
import type { CpuSettings, ImpRecord } from './list-imps';
import { captureImpBefore } from './observe-imp-writes';
import type { ImpDatabase } from './open-database';
import { requireFreeHostLabel } from './require-free-host-label';
import { parseServicePorts } from './service-ports-schema';
import { toImpClash } from './to-imp-clash';
import { toImpRecord } from './to-imp-record';
import { withImpTransaction } from './with-imp-transaction';
import type { ImpTransaction } from './with-imp-transaction';

interface ImpSettings {
  readonly cpu: Readonly<CpuSettings>;
  readonly vcpus: number;
  readonly httpPort: number;

  // where the imp sits afterwards; left out, the imp stays where it is
  readonly project?: string | null;
  readonly labels?: Readonly<Record<string, string>>;

  // runs first in the transaction that writes them
  readonly check?: (trx: ImpTransaction) => Promise<void>;
}

// An update that changes the project checks the host label in the same transaction as the write,
// as an insert does. Another imp holding the label refuses it, with nothing changed.
export function updateImpSettings(
  db: ImpDatabase,
  id: string,
  settings: Readonly<ImpSettings>,
): Promise<ImpRecord> {
  const cpu = settings.cpu;

  return withImpTransaction(db, async (trx, at) => {
    await settings.check?.(trx);

    const current = await trx
      .selectFrom('imps')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

    if (settings.project !== undefined) {
      await requireFreeHostLabel(trx, {
        id,
        project: settings.project,
        name: current.name,
        servicePorts: parseServicePorts(current.service_ports),
      });
    }

    await captureImpBefore(trx, id);

    const row = await trx
      .updateTable('imps')
      .set({
        cpu_limit: cpu.limit,
        cpu_weight: cpu.weight,
        vcpus: settings.vcpus,
        http_port: settings.httpPort,
        ...(settings.project !== undefined && { project: settings.project }),
        ...(settings.labels !== undefined && { labels: JSON.stringify(settings.labels) }),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        throw toImpClash(error) ?? error;
      });

    const updated = toImpRecord(row);
    const fromHostLabel = formatHostLabel(current);

    return appendImpChange(trx, at, updated, {
      reason: 'updated',
      was: toImpRecord(current),
      ...(formatHostLabel(updated) !== fromHostLabel && { fromHostLabel }),
    });
  });
}

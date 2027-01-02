import { formatHostLabel } from '@impz/api';
import type { ImpDatabase, ImpTransaction } from '../../platform/db/open-database';
import { appendImpChange } from '../events/append-imp-change';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { checkFreeHostLabel } from './check-free-host-label';
import type { CpuSettings, ImpRecord } from './list-imps';
import { captureImpBefore } from './observe-imp-writes';
import { parseServicePorts } from './service-ports-schema';
import { toImpRecord } from './to-imp-record';
import { withRefusableTransaction } from './with-refusable-transaction';

interface ImpSettings {
  readonly cpu: Readonly<CpuSettings>;
  readonly vcpus: number;
  readonly httpPort: number;

  // where the imp sits afterwards; left out, the imp stays where it is
  readonly project?: string | null;
  readonly labels?: Readonly<Record<string, string>>;

  // runs first in the transaction that writes them
  readonly check?: (trx: ImpTransaction) => Promise<Refused | null>;
}

// An update that changes the project checks the host label in the same transaction as the write,
// as an insert does. Another imp holding the label refuses it, with nothing changed.
export function updateImpSettings(
  db: ImpDatabase,
  id: string,
  settings: Readonly<ImpSettings>,
): Promise<ImpRecord | Refused> {
  const cpu = settings.cpu;

  return withRefusableTransaction(db, async (trx, at) => {
    const denied = await settings.check?.(trx);

    if (isRefused(denied)) {
      return denied;
    }

    const current = await trx
      .selectFrom('imps')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

    if (settings.project !== undefined) {
      const taken = await checkFreeHostLabel(trx, {
        id,
        project: settings.project,
        name: current.name,
        servicePorts: parseServicePorts(current.service_ports),
      });

      if (taken !== null) {
        return taken;
      }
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
      .executeTakeFirstOrThrow();

    const updated = toImpRecord(row);
    const fromHostLabel = formatHostLabel(current);

    return appendImpChange(trx, at, updated, {
      reason: 'updated',
      was: toImpRecord(current),
      ...(formatHostLabel(updated) !== fromHostLabel && { fromHostLabel }),
    });
  });
}

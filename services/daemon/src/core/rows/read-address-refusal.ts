import type { ImpQueries } from '../../platform/db/open-database';
import { findAddressRefusal } from './find-address-refusal';
import type { AddressRefusal, AddressedImp } from './find-address-refusal';
import type { ImpRecord } from './list-imps';
import { parseServicePorts } from './service-ports-schema';
import { toImpRecord } from './to-imp-record';

// Why the imps this host holds bar an imp from its addresses, or null when none does.
export async function readAddressRefusal(
  db: ImpQueries,
  claim: Readonly<AddressedImp>,
): Promise<AddressRefusal<ImpRecord> | null> {
  const rows = await db
    .selectFrom('imps')
    .select(['id', 'project', 'name', 'service_ports'])
    .orderBy('name')
    .execute();

  const refusal = findAddressRefusal(
    claim,
    rows.map((row) => ({
      id: row.id,
      project: row.project,
      name: row.name,
      servicePorts: parseServicePorts(row.service_ports),
    })),
  );

  if (refusal?.kind !== 'taken') {
    return refusal;
  }

  const holder = await db
    .selectFrom('imps')
    .selectAll()
    .where('id', '=', refusal.holder.id)
    .executeTakeFirst();

  // the imp may have given the address up since the first read
  return holder === undefined ? null : findAddressRefusal(claim, [toImpRecord(holder)]);
}

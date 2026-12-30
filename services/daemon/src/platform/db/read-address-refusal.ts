import type { ImpAttributes } from '@impz/api';
import { findAddressRefusal } from './find-address-refusal';
import type { AddressRefusal, AddressedImp } from './find-address-refusal';
import type { ImpQueries } from './open-database';
import { parseServicePorts } from './service-ports-schema';
import { toImpAttributes } from './to-imp-attributes';
import { toImpRecord } from './to-imp-record';

// Why the imps this host holds bar an imp from its addresses, or null when none does.
export async function readAddressRefusal(
  db: ImpQueries,
  claim: Readonly<AddressedImp>,
): Promise<AddressRefusal<AddressedImp & ImpAttributes> | null> {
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

  const row = await db
    .selectFrom('imps')
    .selectAll()
    .where('id', '=', refusal.holder.id)
    .executeTakeFirst();

  // an imp removed since the first read holds nothing
  return row === undefined
    ? null
    : { ...refusal, holder: { ...refusal.holder, ...toImpAttributes(toImpRecord(row)) } };
}

import { findAddressRefusal } from './find-address-refusal';
import type { AddressRefusal, AddressedImp } from './find-address-refusal';
import type { ImpQueries } from './open-database';
import { parseServicePorts } from './service-ports-schema';

// Why the imps this host holds bar an imp from its addresses, or null when none does.
export async function readAddressRefusal(
  db: ImpQueries,
  claim: Readonly<AddressedImp>,
): Promise<AddressRefusal | null> {
  const rows = await db
    .selectFrom('imps')
    .select(['id', 'project', 'name', 'service_ports'])
    .orderBy('name')
    .execute();

  return findAddressRefusal(
    claim,
    rows.map((row) => ({
      id: row.id,
      project: row.project,
      name: row.name,
      servicePorts: parseServicePorts(row.service_ports),
    })),
  );
}

import { formatServiceLabel } from '@impz/api';
import type { ImpRecord } from './list-imps';
import type { ImpQueries } from './open-database';
import { toImpRecord } from './to-imp-record';

export interface AddressedService {
  readonly imp: ImpRecord;
  readonly name: string;
  readonly port: number;
}

// The service served at a host label. The label function decides, so nothing splits a label.
export async function readServiceByLabel(
  db: ImpQueries,
  label: string,
): Promise<AddressedService | undefined> {
  const rows = await db.selectFrom('imps').selectAll().where('service_ports', '<>', '{}').execute();

  return rows
    .map((row) => toImpRecord(row))
    .flatMap((imp) => Object.entries(imp.servicePorts).map(([name, port]) => ({ imp, name, port })))
    .find((service) => formatServiceLabel(service.imp, service.name) === label);
}

import { writeFeatureRow } from '../../../platform/db/list-feature-rows';
import { updateImpAwakeUntil } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { calculateAwakeUntil } from '../calculate-lease-end';
import type { LeaseRow } from '../types';
import { buildMockLeaseRow } from './build-mock-lease-row';

type SeededLease = Partial<Omit<LeaseRow, 'impID'>> & { readonly impID: string };

// Writes a lease that no request can take, such as another holder's or one with no end.
export async function seedLease(db: ImpDatabase, input: SeededLease): Promise<void> {
  const { impID, ...overrides } = input;
  const mock = buildMockLeaseRow(overrides);

  await writeFeatureRow(db, 'imp_leases', {
    imp_id: impID,
    principal: mock.principal,
    label: mock.label,
    display: mock.display,
    until: mock.until,
    created_at: mock.createdAt,
  });

  const rows = await db
    .selectFrom('imp_leases')
    .select('until')
    .where('imp_id', '=', impID)
    .execute();

  await updateImpAwakeUntil(db, impID, calculateAwakeUntil(rows));
}

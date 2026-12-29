import type { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { buildMockLeaseRecord } from './build-mock-lease-record';

type SeedDeps = Pick<Awaited<ReturnType<typeof startTestImpd>>, 'db'>;

interface LeasesInput {
  readonly count: number;
  readonly nowMs: number;
}

// Many holds at once on one imp: a write of one lease at a time refuses past the limit that this
// seed is there to cross.
export async function seedLeases(
  deps: SeedDeps,
  impID: string,
  input: Readonly<LeasesInput>,
): Promise<void> {
  await deps.db
    .insertInto('imp_leases')
    .values(
      Array.from({ length: input.count }, (_unused, index) => ({
        imp_id: impID,
        principal: `tailnet:n${String(index)}`,
        label: 'hold',
        display: 'root',
        until: input.nowMs + 600_000,
        created_at: input.nowMs,
      })),
    )
    .execute();
}

type HistoricalLease = ReturnType<typeof buildMockLeaseRecord>;

export async function seedStoredLeases(deps: SeedDeps, rows: readonly HistoricalLease[]) {
  await deps.db.insertInto('imp_leases').values(rows).execute();
}

export async function seedHiddenImp(deps: SeedDeps, impID: string) {
  await deps.db
    .updateTable('imps')
    .set({ move_state: 'receiving' })
    .where('id', '=', impID)
    .execute();
}

export async function seedSendingImp(deps: SeedDeps, impID: string) {
  await deps.db
    .updateTable('imps')
    .set({ move_state: 'sending' })
    .where('id', '=', impID)
    .execute();
}

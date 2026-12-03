import type { SeedDeps } from './types';

interface LeasesInput {
  readonly count: number;
  readonly nowMs: number;
}

// Many holds at once on one imp: a write of one lease at a time refuses past the limit that this
// seed is there to cross.
export async function seedLeases(
  deps: SeedDeps,
  impId: string,
  input: Readonly<LeasesInput>,
): Promise<void> {
  await deps.db
    .insertInto('imp_leases')
    .values(
      Array.from({ length: input.count }, (_unused, index) => ({
        imp_id: impId,
        principal: `tailnet:n${String(index)}`,
        label: 'hold',
        display: 'root',
        until: input.nowMs + 600_000,
        created_at: input.nowMs,
      })),
    )
    .execute();
}

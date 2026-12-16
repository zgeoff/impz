import type { SeedDeps } from './types';

// A cold boot stamped at another time than the clock gave it, as a clock that jumped leaves it.
export async function seedColdBootAt(deps: SeedDeps, bootId: string, atMs: number): Promise<void> {
  await deps.db
    .updateTable('imp_cold_boots')
    .set({ at: atMs })
    .where('boot_id', '=', bootId)
    .execute();
}

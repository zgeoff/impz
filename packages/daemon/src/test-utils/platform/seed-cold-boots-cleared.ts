import type { SeedDeps } from './types';

// An imp with no cold boot on record, as one is before the first boot that a wake finds new.
export async function seedColdBootsCleared(deps: SeedDeps, impId: string): Promise<void> {
  await deps.db.deleteFrom('imp_cold_boots').where('imp_id', '=', impId).execute();
}

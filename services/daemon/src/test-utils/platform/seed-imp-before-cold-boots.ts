import type { SeedDeps } from './types';

// An imp that an impd from before migration 015 created: no cold boot is on record for its guest,
// so its next wake records the boot it finds as unknown. Every impd since records each boot.
export async function seedImpBeforeColdBoots(deps: SeedDeps, impId: string): Promise<void> {
  await deps.db.deleteFrom('imp_cold_boots').where('imp_id', '=', impId).execute();
}

import type { SeedDeps } from './types';

// An imp that was created with its identity reset still pending, as a fork or a restore leaves it.
export async function seedImpIdentityResetPending(deps: SeedDeps, impId: string): Promise<void> {
  await deps.db
    .updateTable('imps')
    .set({ identity_reset_pending: 1 })
    .where('id', '=', impId)
    .execute();
}

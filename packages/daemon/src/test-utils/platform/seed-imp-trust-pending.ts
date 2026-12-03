import type { SeedDeps } from './types';

// An imp that a warm move committed and whose trust no boot has restored yet, without the move.
export async function seedImpTrustPending(deps: SeedDeps, impId: string): Promise<void> {
  await deps.db.updateTable('imps').set({ trust_pending: 1 }).where('id', '=', impId).execute();
}

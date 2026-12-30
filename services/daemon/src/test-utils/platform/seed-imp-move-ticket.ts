import type { SeedDeps } from './types';

// Hands a staged imp to another ticket, which no move of its own does: a test of a receive whose
// staged copy belongs to another ticket needs it.
export async function seedImpMoveTicket(
  deps: SeedDeps,
  impId: string,
  ticketId: string,
): Promise<void> {
  await deps.db
    .updateTable('imps')
    .set({ claim_key: `arriving/${ticketId}` })
    .where('id', '=', impId)
    .where('claim_feature', '=', 'moves')
    .execute();
}

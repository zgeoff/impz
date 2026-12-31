import type { SeedDeps } from './types';

// Every grant of the imp with a filter that is no JSON: only a hand edit of the database leaves one.
export async function seedUnparsableGrantFilters(deps: SeedDeps, impID: string): Promise<void> {
  await deps.db
    .updateTable('grants')
    .set({ filter: 'not json' })
    .where('imp_id', '=', impID)
    .execute();
}

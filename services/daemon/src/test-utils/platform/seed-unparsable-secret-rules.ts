import type { SeedDeps } from './types';

// A secret whose rules are no JSON: only a hand edit of the database leaves one.
export async function seedUnparsableSecretRules(deps: SeedDeps, name: string): Promise<void> {
  await deps.db
    .updateTable('secrets')
    .set({ rules: 'not json' })
    .where('name', '=', name)
    .execute();
}

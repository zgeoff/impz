import type { SeedDeps } from './types';

// A secret whose env names differ from the ones its kind gives, as an edit of the row leaves it.
export async function seedSecretEnv(
  deps: SeedDeps,
  name: string,
  env: readonly string[],
): Promise<void> {
  await deps.db
    .updateTable('secrets')
    .set({ env: JSON.stringify(env) })
    .where('name', '=', name)
    .execute();
}

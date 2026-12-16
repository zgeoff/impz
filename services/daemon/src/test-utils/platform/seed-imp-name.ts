import type { SeedDeps } from './types';

// An imp under a name that create refuses, as an older impd stored it.
export async function seedImpName(
  deps: SeedDeps,
  input: Readonly<{ readonly from: string; readonly to: string }>,
): Promise<void> {
  await deps.db
    .updateTable('imps')
    .set({ name: input.to })
    .where('name', '=', input.from)
    .execute();
}

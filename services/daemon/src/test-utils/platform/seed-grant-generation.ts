import type { SeedDeps } from './types';

// Grants made against another generation of their secret than the one it holds now, as a rotation
// of the secret leaves them.
export async function seedGrantGeneration(deps: SeedDeps, generation: string): Promise<void> {
  await deps.db.updateTable('grants').set({ secret_generation: generation }).execute();
}

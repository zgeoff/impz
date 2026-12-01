import type { SeedDeps } from './types';

// A user row that another process deleted, so this process fires no revoke event for it.
export async function seedDeletedUser(deps: SeedDeps, id: string): Promise<void> {
  await deps.db.deleteFrom('user').where('id', '=', id).execute();
}

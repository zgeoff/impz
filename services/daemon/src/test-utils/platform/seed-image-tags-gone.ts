import type { SeedDeps } from './types';

// Every image name, removed by another impd that left the names' own rows behind.
export async function seedImageTagsGone(deps: SeedDeps): Promise<void> {
  await deps.db.deleteFrom('file_holds').where('holder', '=', 'images').execute();
}

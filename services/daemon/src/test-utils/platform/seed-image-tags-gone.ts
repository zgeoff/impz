import type { SeedDeps } from './types';

// Every image name, removed by an impd from before the file holds, through the view it writes to.
export async function seedImageTagsGone(deps: SeedDeps): Promise<void> {
  await deps.db.deleteFrom('artifact_tags').where('scope', '=', 'images').execute();
}

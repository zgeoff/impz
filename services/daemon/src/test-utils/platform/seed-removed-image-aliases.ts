import type { DirectSeedDeps } from './types';

// Every alias gone, removed by a statement of its own in the middle of another call: a hook on the
// database runs synchronously, so this seed does too.
export function seedRemovedImageAliases(deps: DirectSeedDeps): void {
  deps.db.sqlite.run("DELETE FROM artifact_tags WHERE scope = 'images' AND alias_of IS NOT NULL");
}

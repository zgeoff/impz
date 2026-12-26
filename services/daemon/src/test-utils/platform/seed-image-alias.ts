import type { DirectSeedDeps } from './types';

// An alias of an image written by a statement of its own, in the middle of another call: a hook
// on the database runs synchronously, so this seed does too.
export function seedImageAlias(
  deps: DirectSeedDeps,
  alias: string,
  image: Readonly<{ id: string; name: string }>,
): void {
  deps.db.sqlite.run(
    `INSERT INTO artifact_tags (scope, name, artifact_id, alias_of, ref, created_at)
     VALUES ('images', ?, ?, ?, NULL, 1)`,
    [alias, image.id, image.name],
  );
}

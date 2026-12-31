import type { DirectSeedDeps } from './types';

// An alias of an image written by a statement of its own, in the middle of another call: a hook
// on the database runs synchronously, so this seed does too.
export function seedImageAlias(
  deps: DirectSeedDeps,
  alias: string,
  image: Readonly<{ name: string }>,
): void {
  deps.db.sqlite.run('INSERT INTO image_aliases (alias, name) VALUES (?, ?)', [alias, image.name]);
}

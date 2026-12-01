import type { SeedDeps } from './types';

// An alias of an image written by a statement of its own, in the middle of another call: a hook
// on the database runs synchronously, so this seed does too.
export function seedImageAlias(deps: SeedDeps, alias: string, imageId: string): void {
  deps.db.sqlite.run('INSERT INTO image_aliases (name, image_id, updated_at) VALUES (?, ?, 1)', [
    alias,
    imageId,
  ]);
}

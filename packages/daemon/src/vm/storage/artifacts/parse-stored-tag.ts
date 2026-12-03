import type { StoredTag } from './to-stored-tag';
import type { Tag } from './types';

export function parseStoredTag(stored: StoredTag): Tag {
  if (stored.scope === 'images' || stored.scope === 'boot') {
    return { scope: stored.scope, name: stored.name };
  }

  return { scope: { imp: stored.scope.replace(/^imp:/u, '') }, name: stored.name };
}

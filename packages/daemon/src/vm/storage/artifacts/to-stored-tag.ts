import type { StoredTag, Tag } from './types';

export function toStoredTag(tag: Tag): StoredTag {
  const scope = typeof tag.scope === 'string' ? tag.scope : `imp:${tag.scope.imp}`;

  return { scope, name: tag.name };
}

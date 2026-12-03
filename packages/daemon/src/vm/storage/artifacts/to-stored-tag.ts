import type { Tag } from './types';

export interface StoredTag {
  readonly scope: string;
  readonly name: string;
}

export function toStoredTag(tag: Tag): StoredTag {
  const scope = typeof tag.scope === 'string' ? tag.scope : `imp:${tag.scope.imp}`;

  return { scope, name: tag.name };
}

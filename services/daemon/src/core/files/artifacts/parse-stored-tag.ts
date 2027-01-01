import type { StoredTag, Tag } from './types';

const IMP_SCOPE = 'imp:';

export function parseStoredTag(stored: StoredTag): Tag {
  if (stored.scope === 'boot') {
    return { scope: stored.scope, name: stored.name };
  }

  if (!stored.scope.startsWith(IMP_SCOPE)) {
    throw new Error(`no files take a tag in the scope ${stored.scope}`);
  }

  return { scope: { imp: stored.scope.slice(IMP_SCOPE.length) }, name: stored.name };
}

import type { Tag } from './types';

// An image name and an imp's `sleep` tag move to a newer artifact. A checkpoint label never does.
export function isMovingTag(tag: Tag): boolean {
  return tag.scope === 'images' || (typeof tag.scope === 'object' && tag.name === 'sleep');
}

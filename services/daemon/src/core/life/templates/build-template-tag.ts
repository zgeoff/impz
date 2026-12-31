import type { Tag } from '../../../vm/storage/artifacts/types';

export function buildTemplateTag(key: string): Tag {
  return { scope: 'boot', name: key };
}

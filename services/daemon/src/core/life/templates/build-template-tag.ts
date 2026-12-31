import type { Tag } from '../../files/artifacts/types';

export function buildTemplateTag(key: string): Tag {
  return { scope: 'boot', name: key };
}

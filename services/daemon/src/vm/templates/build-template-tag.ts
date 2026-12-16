import type { Tag } from '../storage/artifacts/types';

export function buildTemplateTag(key: string): Tag {
  return { scope: 'boot', name: key };
}

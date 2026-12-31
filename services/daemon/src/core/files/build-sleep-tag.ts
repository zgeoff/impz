import type { Tag } from './artifacts/types';

export function buildSleepTag(impId: string): Tag {
  return { scope: { imp: impId }, name: 'sleep' };
}

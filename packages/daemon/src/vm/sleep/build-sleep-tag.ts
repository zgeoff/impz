import type { Tag } from '../storage/artifacts/types';

export function buildSleepTag(impId: string): Tag {
  return { scope: { imp: impId }, name: 'sleep' };
}

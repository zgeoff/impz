import type { GenerationMeta } from '../types';

export function countLogBytes(meta: Pick<GenerationMeta, 'segments'>): number {
  return meta.segments.reduce((sum, segment) => sum + segment.length, 0);
}

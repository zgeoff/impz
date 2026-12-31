import type { GenerationMeta } from '../types';
import { getLogBounds } from './plan-log-read';
import type { LogBounds } from './plan-log-read';

export function getGenerationBounds(meta: GenerationMeta): LogBounds {
  return getLogBounds(meta.segments, meta.origin);
}

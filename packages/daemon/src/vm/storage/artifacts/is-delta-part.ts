import type { DeltaPart, PartName } from './types';

// true for a layer of a checkpoint history, whose file goes by the part's own name
export function isDeltaPart(part: PartName): part is DeltaPart {
  return part.startsWith('delta-');
}

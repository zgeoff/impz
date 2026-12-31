import { isDeltaPart } from '../../../vm/storage/is-delta-part';
import type { PartName } from '../../../vm/storage/types';

// every layer of a checkpoint history shares one type, whatever its number
export function toPartMediaType(part: PartName): string {
  return isDeltaPart(part)
    ? 'application/vnd.impz.part.disk-delta.v1'
    : `application/vnd.impz.part.${part}.v1`;
}

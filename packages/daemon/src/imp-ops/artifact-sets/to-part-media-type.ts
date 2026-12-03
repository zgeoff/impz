import type { PartName } from '../../vm/storage/artifacts/types';

export function toPartMediaType(part: PartName): string {
  return `application/vnd.impz.part.${part}.v1`;
}

import type { PartName } from '../../vm/storage/artifacts/types';
import { ArtifactSetError } from './artifact-set-error';

// The file that a part has in an artifact's folder. A disk part is the raw ext4 image, and the
// storage backends hold no other part yet.
export function toPartFileName(part: PartName): string {
  if (part !== 'disk') {
    throw new ArtifactSetError('PART_UNSUPPORTED', `this host stores no ${part} part yet`);
  }

  return 'disk.ext4';
}

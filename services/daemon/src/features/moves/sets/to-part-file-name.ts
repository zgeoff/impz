import type { PartName } from '../../../vm/storage/artifacts/types';

// The file that a part has in an artifact's folder, as the storage backends read it: a disk part
// is the raw ext4 image, and a memory part is the file of its own name.
export function toPartFileName(part: PartName): string {
  return part === 'disk' ? 'disk.ext4' : part;
}

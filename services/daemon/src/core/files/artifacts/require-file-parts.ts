import type { FilePart, PartName } from '../../../vm/storage/types';

// The parts of an artifact whose bytes are files in its folder. A `zfs-stream` part has no file of
// its own, so a caller that reads part files refuses an artifact that carries one.
export function requireFileParts(artifactId: string, parts: readonly PartName[]): FilePart[] {
  return parts.map((part) => {
    if (part === 'zfs-stream') {
      throw new Error(`artifact ${artifactId} carries a zfs-stream part, which has no file`);
    }

    return part;
  });
}

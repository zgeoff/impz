import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeltaPart } from './artifacts/is-delta-part';
import type { FilePart } from './artifacts/types';

// A disk part is the raw ext4 image: an imp disk captured on XFS is `disk.ext4`, and one built from
// a tar, or captured on ZFS, is `rootfs.ext4`. The part's bytes are the file's, on every backend. A
// memory part, and a layer of a checkpoint history, is the file of its own name.
export function resolveArtifactPartPath(directory: string, part: FilePart): string {
  if (part === 'vmstate' || part === 'mem' || isDeltaPart(part)) {
    return join(directory, part);
  }

  const captured = join(directory, 'disk.ext4');

  return existsSync(captured) ? captured : join(directory, 'rootfs.ext4');
}

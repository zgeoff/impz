import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { PartName } from './artifacts/types';

// A disk part is the raw ext4 image: an imp disk captured on XFS is `disk.ext4`, and one built from
// a tar, or captured on ZFS, is `rootfs.ext4`. The part's bytes are the file's, on every backend. A
// memory part is the file of its own name.
export function resolveArtifactPartPath(directory: string, part: PartName): string {
  if (part === 'vmstate' || part === 'mem') {
    return join(directory, part);
  }

  if (part !== 'disk') {
    throw new Error(`artifact files hold no ${part} part yet`);
  }

  const captured = join(directory, 'disk.ext4');

  return existsSync(captured) ? captured : join(directory, 'rootfs.ext4');
}

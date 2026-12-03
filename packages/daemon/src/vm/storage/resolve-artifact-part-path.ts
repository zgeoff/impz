import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { PartName } from './artifacts/types';

// A disk part is the raw ext4 image: a captured imp disk is `disk.ext4`, and one built from a tar
// is `rootfs.ext4`. The part's bytes are the file's, on every backend.
export function resolveArtifactPartPath(directory: string, part: PartName): string {
  if (part !== 'disk') {
    throw new Error(`artifact files hold no ${part} part yet`);
  }

  const captured = join(directory, 'disk.ext4');

  return existsSync(captured) ? captured : join(directory, 'rootfs.ext4');
}

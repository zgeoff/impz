import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { FilePart } from './artifacts/types';
import type { PartState } from './storage-backend';

// Probe both disk names in the order used by resolveArtifactPartPath. Only an absent
// capture permits a fallback. An I/O error on disk.ext4 would look absent to existsSync.
export async function readPartFileState(directory: string, part: FilePart): Promise<PartState> {
  if (part !== 'disk') {
    return readFileState(join(directory, part));
  }

  const captured = await readFileState(join(directory, 'disk.ext4'));

  return captured === 'missing' ? readFileState(join(directory, 'rootfs.ext4')) : captured;
}

// Stats the file and never opens it, so a large disk costs one call. A file that exists with the
// wrong content is the seal's concern.
async function readFileState(path: string): Promise<PartState> {
  try {
    const file = await stat(path);

    return file.isFile() ? 'present' : 'missing';
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : null;

    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
  }
}

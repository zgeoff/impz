import { stat } from 'node:fs/promises';
import type { PartState } from './storage-backend';

// Stats the file and never opens it, so a large disk costs one call. A file that exists with the
// wrong content is the seal's concern.
export async function readPartFileState(path: string): Promise<PartState> {
  try {
    await stat(path);

    return 'present';
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : null;

    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
  }
}

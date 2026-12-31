import { mkdir, rm } from 'node:fs/promises';

// Nothing in memory knows an upload of an impd that ended, so every file here is left over. An impd
// that builds nothing has no folder.
export async function emptyUploadFolder(path: string | undefined): Promise<void> {
  if (path === undefined) {
    return;
  }

  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true, mode: 0o700 });
}

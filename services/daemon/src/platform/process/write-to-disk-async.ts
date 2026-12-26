import { open } from 'node:fs/promises';

// A snapshot's files must reach disk before the directory that names them.
export async function writeToDiskAsync(paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    const file = await open(path, 'r');

    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }
}

import { stat } from 'node:fs/promises';

export async function readDashboardFile(path: string): Promise<Blob | null> {
  try {
    const entry = await stat(path);

    return entry.isFile() ? Bun.file(path) : null;
  } catch {
    return null;
  }
}

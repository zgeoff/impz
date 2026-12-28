import { stat } from 'node:fs/promises';
import { runDiskCall } from './run-disk-call';

export async function readDiskSize(path: string, signal: AbortSignal): Promise<number | null> {
  try {
    const file = await runDiskCall(() => stat(path), signal);

    if (!file.isFile() || !Number.isSafeInteger(file.size)) {
      throw new Error('The disk size cannot be determined.');
    }

    return file.size;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null;
    }

    throw error;
  }
}

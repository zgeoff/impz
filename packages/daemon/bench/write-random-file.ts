import { randomFillSync } from 'node:crypto';
import { closeSync, openSync, writeSync } from 'node:fs';

const CHUNK_BYTES = 16 * 1024 * 1024;

export function writeRandomFile(path: string, sizeBytes: number): void {
  const descriptor = openSync(path, 'w');
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);

  for (let written = 0; written < sizeBytes; written += CHUNK_BYTES) {
    randomFillSync(chunk);
    writeSync(descriptor, chunk, 0, Math.min(CHUNK_BYTES, sizeBytes - written));
  }

  closeSync(descriptor);
}

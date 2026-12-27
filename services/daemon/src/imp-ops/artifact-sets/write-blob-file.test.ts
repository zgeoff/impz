import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { toSha256Digest } from '../../features/moves/sets/to-sha256-digest';
import { writeBlobFile } from './write-blob-file';

function setupTest() {
  const directory = mkdtempSync(join('/var/tmp', 'write-blob-file-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    path: join(directory, 'blob'),
    signal: new AbortController().signal,

    // a file whose every write takes at most 1000 bytes of what it was given
    openShortFile: async (path: string) => {
      const file = await open(path, 'w');

      return {
        write: (data: Uint8Array, offset: number, length: number, position: number | null) =>
          file.write(data, offset, Math.min(length, 1000), position),
        truncate: (length: number) => file.truncate(length),
        close: () => file.close(),
      };
    },
  };
}

test.each([true, false])(
  '#writeBlobFile keeps every byte when each write stops short and isSparse is %p',
  async (isSparse) => {
    const ctx = setupTest();

    const bytes = new Uint8Array(4096 * 3);

    bytes.fill(5, 0, 4096);
    bytes.fill(6, 4096 * 2, 4096 * 3);

    await writeBlobFile(
      ctx.path,
      {
        mediaType: 'application/octet-stream',
        digest: toSha256Digest(bytes),
        sizeBytes: bytes.length,
      },
      new Blob([bytes]).stream(),
      { signal: ctx.signal, isSparse, openFile: ctx.openShortFile },
    );

    expect(Buffer.compare(readFileSync(ctx.path), bytes)).toBe(0);
  },
);

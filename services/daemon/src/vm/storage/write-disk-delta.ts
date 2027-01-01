import { open, stat } from 'node:fs/promises';
import { roundToPages } from './round-to-pages';
import { streamDiskDelta } from './stream-disk-delta';
import { writeFully } from './write-fully';

// Writes the delta from `base`, or an empty disk, to `current`, awaiting `beforeRecords` with the
// bytes of each batch of records and the length so far before it writes them. Answers the delta's
// length and the disk's length.
export async function writeDiskDelta(
  base: string | null,
  current: string,
  target: string,
  beforeRecords: (recordBytes: number, writtenBytes: number) => Promise<void> = () =>
    Promise.resolve(),
): Promise<{ readonly deltaBytes: number; readonly diskBytes: number }> {
  const file = await open(target, 'w');

  try {
    let written = 0;

    for await (const records of streamDiskDelta(base, current)) {
      await beforeRecords(records.byteLength, written);
      await writeFully(file, records, records.byteLength, written);

      written += records.byteLength;
    }

    await file.sync();

    const stats = await stat(current);

    return { deltaBytes: written, diskBytes: roundToPages(stats.size) };
  } finally {
    await file.close();
  }
}

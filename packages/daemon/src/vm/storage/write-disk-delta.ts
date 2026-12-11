import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { collectDeltaRuns } from './collect-delta-runs';
import {
  DELTA_HEADER_BYTES,
  DELTA_KIND_DATA,
  DELTA_KIND_ZERO,
  DELTA_MAX_RECORD_BYTES,
  DELTA_PAGE_BYTES,
} from './constants';
import { readDataBlocks } from './read-data-blocks';
import { readFully } from './read-fully';
import { writeFully } from './write-fully';

// Writes the delta from `base`, or an empty disk, to `current`: each changed 4 KiB page, compared
// in 1 MiB blocks that hold data in either file, as data or as zeros, awaiting `beforeBlock` with
// the most the delta may take after each block. Answers its length and the disk's length.
export async function writeDiskDelta(
  base: string | null,
  current: string,
  target: string,
  beforeBlock: (maxBytes: number, writtenBytes: number) => Promise<void> = () => Promise.resolve(),
): Promise<{ readonly deltaBytes: number; readonly diskBytes: number }> {
  const files: { current?: FileHandle; base?: FileHandle | undefined; target?: FileHandle } = {};
  const wanted = Buffer.alloc(DELTA_MAX_RECORD_BYTES);
  const present = Buffer.alloc(DELTA_MAX_RECORD_BYTES);
  const header = Buffer.alloc(DELTA_HEADER_BYTES);

  try {
    files.current = await open(current, 'r');

    files.base = base === null ? undefined : await open(base, 'r');

    files.target = await open(target, 'w');

    const currentStats = await files.current.stat();

    // an imp's disk is a whole number of MiB; a shorter tail reads as zeros up to its last page
    const size = roundToPages(currentStats.size);
    const baseStats = files.base === undefined ? undefined : await files.base.stat();
    const baseSize = baseStats?.size ?? 0;
    const compared = Math.min(baseSize, size);

    const baseBlocks =
      files.base === undefined
        ? []
        : readDataBlocks({ fd: files.base.fd, size: compared, blockBytes: DELTA_MAX_RECORD_BYTES });

    const blocks = new Set([
      ...readDataBlocks({ fd: files.current.fd, size, blockBytes: DELTA_MAX_RECORD_BYTES }),
      ...baseBlocks,
    ]);

    let written = 0;

    for (const block of [...blocks].toSorted((left, right) => left - right)) {
      const offset = block * DELTA_MAX_RECORD_BYTES;
      const length = Math.min(DELTA_MAX_RECORD_BYTES, size - offset);

      // at most one record per page, each with its header
      await beforeBlock(
        written + length + (length / DELTA_PAGE_BYTES) * DELTA_HEADER_BYTES,
        written,
      );

      wanted.fill(0);
      present.fill(0);

      await readFully(files.current, wanted, length, offset);

      if (files.base !== undefined && offset < compared) {
        await readFully(files.base, present, Math.min(length, compared - offset), offset);
      }

      for (const run of collectDeltaRuns(wanted, present, length)) {
        header.writeBigUInt64LE(BigInt(offset + run.offset), 0);
        header.writeUInt32LE(run.length, 8);

        const kind = run.kind === 'data' ? DELTA_KIND_DATA : DELTA_KIND_ZERO;

        header.writeUInt8(kind, 12);

        await writeFully(files.target, header, DELTA_HEADER_BYTES, written);

        written += DELTA_HEADER_BYTES;

        if (run.kind === 'data') {
          await writeFully(
            files.target,
            wanted.subarray(run.offset, run.offset + run.length),
            run.length,
            written,
          );

          written += run.length;
        }
      }
    }

    await files.target.sync();

    return { deltaBytes: written, diskBytes: size };
  } finally {
    await files.current?.close();
    await files.base?.close();
    await files.target?.close();
  }
}

function roundToPages(bytes: number): number {
  return Math.ceil(bytes / DELTA_PAGE_BYTES) * DELTA_PAGE_BYTES;
}

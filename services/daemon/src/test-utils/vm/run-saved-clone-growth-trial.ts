import { expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Files, Holds } from '../../core/files/types';
import { buildRefused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';

interface CloneGrowthTrial {
  readonly backend: StorageBackend;
  readonly files: Files;
  readonly holds: Holds;
  readonly readDisk: (id: FilesID) => Promise<string>;
  readonly waitForAllocation: () => Promise<void>;
  readonly primeClone?: (write: (path: string) => Promise<void>) => void;
}

export async function runSavedCloneGrowthTrial(trial: Readonly<CloneGrowthTrial>) {
  const base = toTagged<FilesID>('f-growth-base');
  const id = toTagged<FilesID>('f-growth-child');
  const diskBytes = 256 * 1024;
  const baselineBytes = 64 * 1024;
  const reservedBytes = diskBytes * 4;
  const original = randomBytes(diskBytes);
  const overwritten = randomBytes(diskBytes);
  const hasPrivateBaseline = trial.primeClone !== undefined;
  const readCloneAllocation = trial.backend.readCloneAllocation;

  invariant(readCloneAllocation);

  const saved = await trial.files.createFiles(
    { id: base, kind: 'image', hold: { holder: trial.holds.buildHolder('base') }, roomBytes: 0 },
    (paths) => writeFile(paths.disk, original),
  );

  expect(saved).toMatchObject({ id: base, diskBytes });

  const basePath = await trial.readDisk(base);

  trial.primeClone?.(async (path) => {
    await writeCloneBytes(path, randomBytes(baselineBytes), 0);

    await trial.waitForAllocation();
  });

  const result = await trial.files.createFiles(
    {
      id,
      base,
      kind: 'image',
      hold: { holder: trial.holds.buildHolder('child') },
      roomBytes: reservedBytes,
    },
    async (paths, grow) => {
      const key = basename(dirname(paths.disk));
      const offset = hasPrivateBaseline ? baselineBytes : 0;

      await trial.waitForAllocation();

      const before = await stat(paths.disk);
      const allocationBefore = await readCloneAllocation(key, [paths.disk]);

      await writeCloneBytes(paths.disk, overwritten.subarray(offset), offset);

      await trial.waitForAllocation();

      const after = await stat(paths.disk);
      const allocationAfter = await readCloneAllocation(key, [paths.disk]);

      invariant(allocationBefore !== null && allocationAfter !== null);

      const creditBytes = Math.min(allocationAfter - allocationBefore, reservedBytes);
      const creditWithBaselineBytes = Math.min(allocationAfter, reservedBytes);

      expect(creditBytes).toBeGreaterThan(0);

      expect({ before: before.size, after: after.size }).toStrictEqual({
        before: diskBytes,
        after: diskBytes,
      });

      if (trial.backend.kind !== 'xfs' || !hasPrivateBaseline) {
        expect(after.blocks).toBe(before.blocks);
      }

      const room = await trial.files.readDiskUse();

      const headroomBytes = room.room.freeBytes - room.room.reservedBytes;

      const extraBytes = hasPrivateBaseline
        ? (creditBytes + creditWithBaselineBytes) / 2
        : creditBytes / 2;

      const growthBytes = headroomBytes + Math.floor(extraBytes);

      expect(growthBytes).toBeGreaterThan(headroomBytes);

      if (hasPrivateBaseline) {
        expect({
          fitsWithDelta: growthBytes <= headroomBytes + creditBytes,
          fitsWithBaseline: growthBytes <= headroomBytes + creditWithBaselineBytes,
        }).toStrictEqual({ fitsWithDelta: false, fitsWithBaseline: true });
      }

      await grow(reservedBytes + growthBytes);

      const grown = await trial.files.readDiskUse();

      expect(grown.room.reservedBytes - room.room.reservedBytes).toBe(growthBytes);
    },
  );

  const baseBytes = await readFile(basePath);
  const stages = await trial.backend.readArtifactKeys('new-');

  expect(baseBytes).toStrictEqual(original);
  expect(stages).toStrictEqual([]);

  if (hasPrivateBaseline) {
    expect(result).toStrictEqual(
      buildRefused('DISK_FULL', 'Not enough disk room to save f-growth-child.'),
    );

    const files = await trial.files.listFiles({ id });

    expect(files).toStrictEqual([]);

    return;
  }

  expect(result).toMatchObject({ id, diskBytes });

  const childPath = await trial.readDisk(id);
  const child = await readFile(childPath);

  expect(child).toStrictEqual(overwritten);
}

async function writeCloneBytes(path: string, bytes: Uint8Array, offset: number) {
  const writer = await open(path, 'r+');

  try {
    const written = await writer.write(bytes, 0, bytes.byteLength, offset);

    invariant(written.bytesWritten === bytes.byteLength);

    await writer.sync();
  } finally {
    await writer.close();
  }
}

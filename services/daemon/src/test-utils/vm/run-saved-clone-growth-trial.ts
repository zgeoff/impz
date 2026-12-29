import { expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Files, Holds } from '../../core/files/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';

interface CloneGrowthTrial {
  readonly backend: StorageBackend;
  readonly files: Files;
  readonly holds: Holds;
  readonly readDisk: (id: FilesID) => Promise<string>;
  readonly waitForAllocation: () => Promise<void>;
  readonly primeClone: (write: (path: string) => Promise<void>) => void;
  readonly seedBytes: number;
  readonly baselineWeight: 0 | 1;
  readonly allowedSameBlockCounts: readonly boolean[];
  readonly expected: {
    readonly fitsWithDelta: boolean;
    readonly granted: boolean | null;
    readonly refusal: Refused | null;
    readonly diskLengths: readonly number[];
  };
}

export async function runSavedCloneGrowthTrial(trial: Readonly<CloneGrowthTrial>) {
  const base = toTagged<FilesID>('f-growth-base');
  const id = toTagged<FilesID>('f-growth-child');
  const diskBytes = 256 * 1024;
  const reservedBytes = diskBytes * 4;
  const original = randomBytes(diskBytes);
  const overwritten = randomBytes(diskBytes);
  const readCloneAllocation = trial.backend.readCloneAllocation;

  invariant(readCloneAllocation);

  await trial.files.createFiles(
    { id: base, kind: 'image', hold: { holder: trial.holds.buildHolder('base') }, roomBytes: 0 },
    (paths) => writeFile(paths.disk, original),
  );

  const basePath = await trial.readDisk(base);

  trial.primeClone(async (path) => {
    await writeCloneBytes(path, randomBytes(trial.seedBytes), 0);

    await trial.waitForAllocation();
  });

  const observed: {
    controls?: {
      sizes: readonly number[];
      hasCredit: boolean;
      matchesBlockCount: boolean;
      requiresCredit: boolean;
      fitsWithDelta: boolean;
      fitsWithBaseline: boolean;
    };
    granted: boolean | null;
  } = { granted: null };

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
      const offset = trial.seedBytes;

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

      const room = await trial.files.readDiskUse();

      const headroomBytes = room.room.freeBytes - room.room.reservedBytes;
      const extraBytes = (creditBytes + trial.baselineWeight * creditWithBaselineBytes) / 2;
      const growthBytes = headroomBytes + Math.floor(extraBytes);

      observed.controls = {
        sizes: [before.size, after.size],
        hasCredit: creditBytes > 0,
        matchesBlockCount: trial.allowedSameBlockCounts.includes(before.blocks === after.blocks),
        requiresCredit: growthBytes > headroomBytes,
        fitsWithDelta: growthBytes <= headroomBytes + creditBytes,
        fitsWithBaseline: growthBytes <= headroomBytes + creditWithBaselineBytes,
      };

      await grow(reservedBytes + growthBytes);

      const grown = await trial.files.readDiskUse();

      observed.granted = grown.room.reservedBytes - room.room.reservedBytes === growthBytes;
    },
  );

  const baseBytes = await readFile(basePath);
  const stages = await trial.backend.readArtifactKeys('new-');
  const files = await trial.files.listFiles({ id });

  const copies = await Promise.all(
    files.map(async (file) => {
      const path = await trial.readDisk(file.id);
      const bytes = await readFile(path);

      return bytes.equals(overwritten);
    }),
  );

  invariant(observed.controls);

  const { refusal, ...expected } = trial.expected;

  expect({
    ...observed.controls,
    granted: observed.granted,
    returned: isRefused(result) ? result : { id: result.id, diskBytes: result.diskBytes },
    diskLengths: files.map((file) => file.diskBytes),
    copiesMatch: copies.every(Boolean),
    keptBase: baseBytes.equals(original),
    stages,
  }).toStrictEqual({
    ...expected,
    returned: refusal ?? { id, diskBytes },
    diskLengths: [...expected.diskLengths],
    sizes: [diskBytes, diskBytes],
    hasCredit: true,
    matchesBlockCount: true,
    requiresCredit: true,
    fitsWithBaseline: true,
    copiesMatch: true,
    keptBase: true,
    stages: [],
  });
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

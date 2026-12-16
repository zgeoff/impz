import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { readExtents, readOpenFileExtents } from './read-extents';
import type { ExtentBatchRead, ReadExtentBatch } from './read-extents';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-extents-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const file = join(directory, 'disk.ext4');

  writeFileSync(file, 'disk');

  return { file };
}

test('it reads each batch from the end of the one before until an extent carries the last flag', () => {
  const answers = buildStubAnswerQueue<ExtentBatchRead>([
    {
      extents: [
        { logical: 0, physical: 4096, length: 8192, flags: 0 },
        { logical: 65_536, physical: 40_960, length: 4096, flags: 0x8_00 },
      ],
    },
    { extents: [{ logical: 131_072, physical: 81_920, length: 4096, flags: 0x1 }] },
  ]);

  const readExtentBatch = mock<ReadExtentBatch>(() => answers.next());
  const extents = readOpenFileExtents(7, readExtentBatch);

  expect(extents).toStrictEqual([
    { logical: 0, physical: 4096, length: 8192, flags: 0 },
    { logical: 65_536, physical: 40_960, length: 4096, flags: 0x8_00 },
    { logical: 131_072, physical: 81_920, length: 4096, flags: 0x1 },
  ]);

  expect(readExtentBatch.mock.calls).toStrictEqual([
    [7, 0],
    [7, 69_632],
  ]);
});

test('it reads a file with no extents as none', () => {
  expect(readOpenFileExtents(7, () => ({ extents: [] }))).toStrictEqual([]);
});

test('it gives null when a batch fails after one that succeeded', () => {
  const answers = buildStubAnswerQueue<ExtentBatchRead>([
    { extents: [{ logical: 0, physical: 4096, length: 8192, flags: 0 }] },
    { errno: 95 },
  ]);

  expect(readOpenFileExtents(7, () => answers.next())).toBeNull();
});

test('#readExtents stops with an incomplete read once its clock passes the deadline', async () => {
  const ctx = setupTest();

  const read = await readExtents(ctx.file, 1000, () => 1001);

  expect(read).toStrictEqual({ extents: [], isComplete: false });
});

test('#readExtents reads on when its clock is exactly at the deadline', async () => {
  const ctx = setupTest();

  const read = await readExtents(
    ctx.file,
    1000,
    () => 1000,
    () => ({
      extents: [{ logical: 0, physical: 4096, length: 4096, flags: 0x1 }],
    }),
  );

  expect(read).toStrictEqual({
    extents: [{ logical: 0, physical: 4096, length: 4096, flags: 0x1 }],
    isComplete: true,
  });
});

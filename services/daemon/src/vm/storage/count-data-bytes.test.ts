import { expect, onTestFinished, test } from 'bun:test';
import { closeSync, ftruncateSync, openSync, writeSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countDataBytes } from './count-data-bytes';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'count-data-bytes-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory };
}

test('it counts only the data blocks of a sparse file', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'disk');
  const fd = openSync(path, 'w');

  onTestFinished(() => {
    closeSync(fd);
  });

  ftruncateSync(fd, 8 * 1024 ** 2);
  writeSync(fd, 'first', 0, 'utf8');
  writeSync(fd, 'sixth', 5 * 1024 ** 2, 'utf8');

  const bytes = await countDataBytes(path);

  expect(bytes).toBe(2 * 1024 ** 2);
});

test('it counts the short last block of a file by its length', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'disk');

  await Bun.write(path, 'tail');

  const bytes = await countDataBytes(path);

  expect(bytes).toBe(4);
});

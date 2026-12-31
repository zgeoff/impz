import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyUploadFolder } from './empty-upload-folder';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-upload-folder-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { uploads: join(directory, 'uploads') };
}

test('it removes what an ended impd left in the folder', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.uploads, 'left.tar'), 'a context');
  await Bun.write(join(ctx.uploads, 'left.tar.rewritten'), 'a context');

  await emptyUploadFolder(ctx.uploads);

  const left = await readdir(ctx.uploads);

  expect(left).toStrictEqual([]);
});

test('it makes a missing folder that impd alone can read', async () => {
  const ctx = await setupTest();

  await emptyUploadFolder(ctx.uploads);

  const made = await stat(ctx.uploads);

  expect(made.mode & 0o777).toBe(0o700);
});

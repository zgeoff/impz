import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listEntries } from './list-entries';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'list-entries-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directory };
}

test('it lists the names in a folder in order', async () => {
  const ctx = await setupTest();

  await writeFile(join(ctx.directory, 'b'), '');
  await writeFile(join(ctx.directory, 'a'), '');

  expect(listEntries(ctx.directory)).toStrictEqual(['a', 'b']);
});

test('it lists a folder that does not exist as empty', async () => {
  const ctx = await setupTest();

  expect(listEntries(join(ctx.directory, 'gone'))).toStrictEqual([]);
});

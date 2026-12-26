import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeToDiskAsync } from './write-to-disk-async';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'snapshot-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const path = join(directory, 'mem');

  writeFileSync(path, 'pages');

  return { directory, path };
}

test('it flushes a file and its directory', async () => {
  const ctx = setupTest();

  await expect(writeToDiskAsync([ctx.path, ctx.directory])).resolves.toBeUndefined();
});

test('it reports a missing file after flushing an earlier file', async () => {
  const ctx = setupTest();
  const missing = join(ctx.directory, 'vmstate');

  await expect(writeToDiskAsync([ctx.path, missing, ctx.directory])).rejects.toMatchObject({
    code: 'ENOENT',
    path: missing,
  });
});

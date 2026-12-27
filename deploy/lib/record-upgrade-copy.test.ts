import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBashScript } from '@zgeoff/testing/bin';
import { createTempDir } from '@zgeoff/testing/fs';

function setupTest() {
  const tempDirectory = createTempDir('upgrade-receipt-').path;
  const db = join(tempDirectory, 'db');
  const copy = join(tempDirectory, 'db-copies/nightly.sqlite');
  const stubDirectory = join(tempDirectory, 'bin');

  mkdirSync(stubDirectory);
  mkdirSync(db);
  mkdirSync(join(tempDirectory, 'db-copies'));
  mkdirSync(join(tempDirectory, 'tailnet-names'));
  writeFileSync(join(tempDirectory, 'tailnet-names/host-id'), 'fedcba9876543210fedcba9876543210');
  writeFileSync(join(db, 'imp.sqlite'), '');

  return {
    copy,
    record: (time: string) =>
      runBashScript({
        script: join(import.meta.dir, 'record-upgrade-copy.sh'),
        tempDirectory,
        stubDirectory,
        args: [copy, time],
        commands: ['sqlite3', 'cat', 'sha256sum', 'mktemp', 'ln', 'rm', 'sync'],
        env: {},
      }),
    receipts: () =>
      readdirSync(db)
        .filter((name) => name.startsWith('upgrade-') && !name.endsWith('.source'))
        .map((name) => readFileSync(join(db, name), 'utf8')),
  };
}

test('it keeps the first receipt time when a later upgrade takes the same copy', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.copy, 'one');

  await ctx.record('1800000000');

  const result = await ctx.record('1800000030');

  expect(result).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });

  expect(ctx.receipts()).toStrictEqual([
    expect.stringMatching(/^1800000000 fedcba9876543210fedcba9876543210 [0-9a-f]{32}\n$/v),
  ]);
});

test('it refuses a copy with an adjacent journal', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.copy, 'one');
  writeFileSync(`${ctx.copy}-wal`, 'changes');

  const result = await ctx.record('1800000000');

  expect(result).toStrictEqual({ exitCode: 1, stdout: '', stderr: '' });
  expect(ctx.receipts()).toStrictEqual([]);
});

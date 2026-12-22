import { expect, onTestFinished, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { installSetDrive } from './install-set-drive';

function setupTest() {
  const directory = mkdtempSync('/var/tmp/install-drive-');

  return {
    directory,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

test('#installSetDrive puts a drive that hashes to its sha256 at the target path', async () => {
  const ctx = setupTest();

  onTestFinished(ctx.cleanup);

  const from = join(ctx.directory, 'fetched');
  const to = join(ctx.directory, 'system', 'drive.ext4');

  writeFileSync(from, 'drive bytes');

  await installSetDrive(from, to, createHash('sha256').update('drive bytes').digest('hex'));

  expect(readFileSync(to, 'utf8')).toBe('drive bytes');
});

test('#installSetDrive refuses a drive that hashes to another sha256 and leaves nothing at the path', async () => {
  const ctx = setupTest();

  onTestFinished(ctx.cleanup);

  const from = join(ctx.directory, 'fetched');
  const to = join(ctx.directory, 'system', 'drive.ext4');

  writeFileSync(from, 'other bytes');

  const installing = installSetDrive(
    from,
    to,
    createHash('sha256').update('drive bytes').digest('hex'),
  );

  await expect(installing).rejects.toThrow('the system drive does not match its sha256');

  await Promise.allSettled([installing]);

  expect(existsSync(to)).toBe(false);
});

test('#installSetDrive keeps a drive that is at the path already', async () => {
  const ctx = setupTest();

  onTestFinished(ctx.cleanup);

  const from = join(ctx.directory, 'fetched');
  const to = join(ctx.directory, 'drive.ext4');

  writeFileSync(from, 'new bytes');
  writeFileSync(to, 'held bytes');

  await installSetDrive(from, to, 'ignored');

  expect(readFileSync(to, 'utf8')).toBe('held bytes');
});

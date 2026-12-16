import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeSyncedHead } from './write-synced-head';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'write-synced-head-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { directoryPath: directory };
}

test('it writes the text over the start of a longer file and keeps its length', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.directoryPath, 'rootfs.ext4'), 'rootfs');
  writeSyncedHead(join(ctx.directoryPath, 'rootfs.ext4'), 'warm');

  expect(readFileSync(join(ctx.directoryPath, 'rootfs.ext4'), 'utf8')).toBe('warmfs');
});

test('it throws when the file does not exist', () => {
  const ctx = setupTest();

  expect(() => {
    writeSyncedHead(join(ctx.directoryPath, 'rootfs.ext4'), 'one');
  }).toThrow(/^ENOENT: no such file or directory, open '.+\/rootfs\.ext4'$/u);
});

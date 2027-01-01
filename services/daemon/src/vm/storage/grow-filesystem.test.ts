import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { runChecked } from '../../platform/process/run-checked';
import { growFilesystem } from './grow-filesystem';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'impd-grow-test-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { disk: join(directory, 'disk.ext4') };
}

test.skipIf(Bun.which('mkfs.ext4') === null || Bun.which('resize2fs') === null)(
  'it grows a clean filesystem to fill its file',
  async () => {
    const ctx = setupTest();

    writeFileSync(ctx.disk, '');
    truncateSync(ctx.disk, 64 * 1024 * 1024);

    await runChecked(['mkfs.ext4', '-q', '-F', '-b', '4096', ctx.disk], {}, runCommand);

    truncateSync(ctx.disk, 256 * 1024 * 1024);

    const isGrown = await growFilesystem(ctx.disk, runCommand);
    const header = await runChecked(['dumpe2fs', '-h', ctx.disk], {}, runCommand);

    expect(isGrown).toBeTrue();
    expect(header).toMatch(/^Block count:\s+65536$/mu);
  },
);

test.skipIf(Bun.which('mkfs.ext4') === null || Bun.which('resize2fs') === null)(
  'it leaves the new inode tables of a grown filesystem as holes a check accepts',
  async () => {
    const ctx = setupTest();

    writeFileSync(ctx.disk, '');
    truncateSync(ctx.disk, 64 * 1024 * 1024);

    await runChecked(['mkfs.ext4', '-q', '-F', '-b', '4096', ctx.disk], {}, runCommand);

    truncateSync(ctx.disk, 256 * 1024 * 1024);

    const allocatedBefore = statSync(ctx.disk).blocks * 512;

    const isGrown = await growFilesystem(ctx.disk, runCommand);

    const allocatedAfter = statSync(ctx.disk).blocks * 512;

    const header = await runChecked(['dumpe2fs', '-h', ctx.disk], {}, runCommand);

    expect(isGrown).toBeTrue();
    expect(header).toMatch(/^Block count:\s+65536$/mu);
    expect(allocatedAfter - allocatedBefore).toBeLessThan(1024 * 1024);

    await expect(runChecked(['e2fsck', '-fn', ctx.disk], {}, runCommand)).toResolve();
  },
);

test.skipIf(Bun.which('mkfs.ext4') === null || Bun.which('resize2fs') === null)(
  'it leaves an unclean filesystem for the guest to grow',
  async () => {
    const ctx = setupTest();

    writeFileSync(ctx.disk, '');
    truncateSync(ctx.disk, 64 * 1024 * 1024);

    await runChecked(['mkfs.ext4', '-q', '-F', '-b', '4096', ctx.disk], {}, runCommand);

    // A VM killed with its filesystem mounted leaves this state.
    await runChecked(['debugfs', '-w', '-R', 'ssv state 0', ctx.disk], {}, runCommand);

    truncateSync(ctx.disk, 256 * 1024 * 1024);

    const isGrown = await growFilesystem(ctx.disk, runCommand);
    const header = await runChecked(['dumpe2fs', '-h', ctx.disk], {}, runCommand);

    expect(isGrown).toBeFalse();
    expect(header).toMatch(/^Block count:\s+16384$/mu);
  },
);

test.each([
  'Filesystem state: clean',
  'Filesystem state: clean\nFilesystem features:\nJournal inode: 8',
  'Filesystem state: clean\nFilesystem features: needs_recovery extent',
  'Filesystem state: clean\nFilesystem features: ???',
])('it never runs resize2fs after this incomplete or unsafe header %s', async (header) => {
  const calls: string[] = [];

  const fitted = await growFilesystem('/disk', (argv) => {
    calls.push(argv.join(' '));

    return Promise.resolve({ exitCode: 0, stdout: header, stderr: '' });
  });

  expect(fitted).toBeFalse();
  expect(calls).toStrictEqual(['dumpe2fs -h /disk']);
});

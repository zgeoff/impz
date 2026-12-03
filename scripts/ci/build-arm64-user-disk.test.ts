import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

// docker, sudo and mkfs.ext4 are stand-ins: sudo runs its command as this user, so the
// script's tar, rm and chown work on a temp folder.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-user-disk-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const script = new URL('build-arm64-user-disk.sh', import.meta.url).pathname;

  const stubs = join(directory, 'stubs');

  createStubBin(stubs, 'docker', {
    script: [
      '#!/bin/bash',
      'case "$1" in',
      '  create) echo container-1 ;;',
      '  export) head -c 10240 /dev/zero ;;',
      'esac',
      '',
    ].join('\n'),
  });

  createStubBin(stubs, 'mkfs.ext4');

  createStubBin(stubs, 'sudo', {
    script: '#!/bin/bash\nif [ "$1" = chown ]; then exit 0; fi\nexec "$@"\n',
  });

  return {
    script,
    stubs,
    out: join(directory, 'user.ext4'),
    runScript: (args: string[]) =>
      Bun.spawnSync([script, ...args], {
        env: { PATH: `${stubs}:${process.env['PATH'] ?? ''}` },
      }),
  };
}

test('it exports an arm64 image into a sparse ext4 file of the size it is given', () => {
  const ctx = setupTest();
  const result = ctx.runScript(['imp-base-arm64-ci:ci', ctx.out, '3']);

  expect(result.exitCode).toBe(0);
  expect(statSync(ctx.out).size).toBe(3 * 1024 ** 3);

  const calls = readStubCalls(ctx.stubs);

  expect(calls.filter((call) => call.name === 'docker').map((call) => call.argv)).toStrictEqual([
    ['create', '--platform', 'linux/arm64', 'imp-base-arm64-ci:ci', 'true'],
    ['export', 'container-1'],
    ['rm', '-f', 'container-1'],
  ]);

  expect(
    calls.filter((call) => call.name === 'mkfs.ext4').map((call) => call.argv.slice(0, 2)),
  ).toStrictEqual([['-q', '-d']]);
});

test('it makes the file 8 GiB when it is given no size', () => {
  const ctx = setupTest();
  const result = ctx.runScript(['imp-base-arm64-ci:ci', ctx.out]);

  expect(result.exitCode).toBe(0);
  expect(statSync(ctx.out).size).toBe(8 * 1024 ** 3);
});

test('it refuses a call without an image and an output file', () => {
  const ctx = setupTest();
  const result = ctx.runScript(['imp-base-arm64-ci:ci']);

  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toBe(`usage: ${ctx.script} IMAGE OUT [SIZE_GIB]\n`);
  expect(existsSync(ctx.out)).toBeFalse();
  expect(readStubCalls(ctx.stubs)).toStrictEqual([]);
});

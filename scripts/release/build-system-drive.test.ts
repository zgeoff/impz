import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

// The script builds through docker, which a stand-in on PATH replaces.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-build-system-drive-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const stubs = join(directory, 'stubs');
  const build = join(directory, 'build');

  createStubBin(stubs, 'docker');

  return {
    build,
    readDockerArgv: () => readStubCalls(stubs).map((call) => call.argv),
    runScript: (args: string[]) => {
      const result = Bun.spawnSync([join(import.meta.dir, 'build-system-drive.sh'), ...args], {
        env: { PATH: `${stubs}:${process.env['PATH'] ?? ''}`, IMP_BUILD: build },
      });

      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    },
  };
}

test.each<{ arch: string[]; platform: string; destination: string; drive: string }>([
  { arch: [], platform: 'linux/amd64', destination: '', drive: 'imp-system.squashfs' },
  { arch: ['x86_64'], platform: 'linux/amd64', destination: '', drive: 'imp-system.squashfs' },
  {
    arch: ['arm64'],
    platform: 'linux/arm64',
    destination: '/arm64',
    drive: 'imp-system-arm64.squashfs',
  },
])('it builds the system drive for $platform when the architecture is $arch', (row) => {
  const ctx = setupTest();
  const result = ctx.runScript(row.arch);

  expect(result).toStrictEqual({
    exitCode: 0,
    stdout: `${ctx.build}${row.destination}/${row.drive}\n`,
    stderr: '',
  });

  expect(ctx.readDockerArgv()).toStrictEqual([
    [
      'buildx',
      'build',
      '-q',
      '-f',
      expect.stringMatching(/\/host\/Dockerfile$/u),
      '--platform',
      row.platform,
      '--target',
      'system-drive',
      '--output',
      `type=local,dest=${ctx.build}${row.destination}`,
      expect.any(String),
    ],
  ]);
});

test('it refuses an architecture it does not know and builds nothing', () => {
  const ctx = setupTest();
  const result = ctx.runScript(['riscv64']);

  expect(result).toStrictEqual({
    exitCode: 2,
    stdout: '',
    stderr: `usage: ${join(import.meta.dir, 'build-system-drive.sh')} [x86_64 | arm64]\n`,
  });

  expect(ctx.readDockerArgv()).toStrictEqual([]);
});

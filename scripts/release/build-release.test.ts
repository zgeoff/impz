import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-build-release-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const stubs = join(directory, 'stubs');

  createStubBin(stubs, 'sleep');

  return {
    stubsPath: stubs,
    runScript: (args: string[]) => {
      const result = Bun.spawnSync([join(import.meta.dir, 'build-release.sh'), ...args], {
        env: { PATH: `${stubs}:${process.env['PATH'] ?? ''}`, IMP_VERSION: '9.1.0' },
      });

      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        builds: readStubCalls(stubs)
          .filter((call) => call.name === 'docker')
          .map((call) => call.argv.join(' ')),
      };
    },
  };
}

test('it builds the release image again, with the same arguments, after a registry 429', () => {
  const ctx = setupTest();

  createStubBin(ctx.stubsPath, 'docker', {
    answers: [
      { args: ['buildx', 'build'], exitCode: 1, stderr: 'ERROR: 429 Too Many Requests\n' },
      { args: ['buildx', 'build'] },
    ],
  });

  const build = expect.stringMatching(
    /^buildx build -f \S+\/host\/Dockerfile --target release --platform linux\/amd64 --build-arg IMP_VERSION=9\.1\.0 -t imp-host:9\.1\.0 --load --build-context system-files=\/guest \S+$/u,
  );

  expect(ctx.runScript(['--build-context', 'system-files=/guest'])).toStrictEqual({
    exitCode: 0,
    stdout: 'imp-host:9.1.0\n',
    builds: [build, build],
  });
});

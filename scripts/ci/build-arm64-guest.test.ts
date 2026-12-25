import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-build-arm64-guest-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const stubs = join(directory, 'stubs');
  const out = join(directory, 'out');

  createStubBin(stubs, 'sleep');

  return {
    stubsPath: stubs,
    outPath: out,
    runScript: () => {
      const result = Bun.spawnSync([join(import.meta.dir, 'build-arm64-guest.sh')], {
        env: { PATH: `${stubs}:${process.env['PATH'] ?? ''}`, ARM64_OUT: out },
      });

      return {
        exitCode: result.exitCode,
        builds: readStubCalls(stubs)
          .filter((call) => call.name === 'docker')
          .map((call) => call.argv.join(' ')),
      };
    },
  };
}

test('it builds the arm64 system files again after a registry 429', () => {
  const ctx = setupTest();

  createStubBin(ctx.stubsPath, 'docker', {
    answers: [
      { args: ['buildx', 'build'], exitCode: 1, stderr: 'ERROR: 429 Too Many Requests\n' },
      { args: ['buildx', 'build'] },
    ],
  });

  const build = expect.stringMatching(
    new RegExp(
      `^buildx build -f \\S+/host/Dockerfile --target system-files --platform linux/arm64 --output type=local,dest=${ctx.outPath} `,
      'u',
    ),
  );

  expect(ctx.runScript()).toStrictEqual({ exitCode: 0, builds: [build, build] });
});

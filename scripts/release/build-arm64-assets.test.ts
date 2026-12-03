import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { $ } from 'bun';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-build-arm64-assets-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  mkdirSync(join(directory, 'tree'));

  return {
    directoryPath: directory,
    tree: join(directory, 'tree'),
    scriptPath: join(import.meta.dir, 'build-arm64-assets.ts'),

    // a docker whose buildx build leaves the named assets in the output folder
    stubDocker: (assets: readonly string[]) => {
      createStubBin(directory, 'docker', {
        script: `#!/bin/bash
for arg in "$@"; do
  case "$arg" in
    type=local,dest=*) dest=\${arg#type=local,dest=} ;;
  esac
done
mkdir -p "$dest"
for asset in ${assets.map((asset) => formatShellWord(asset)).join(' ')}; do
  : >"$dest/$asset"
done
exit 0`,
      });
    },
  };
}

test('it builds the arm64 kernel and drive for linux/arm64 into the folder, with the extra buildx arguments', async () => {
  const ctx = setupTest();

  ctx.stubDocker(['Image-arm64', 'imp-system-arm64.squashfs']);

  const result = await $`bun ${ctx.scriptPath} arm64-assets --cache-from type=gha,scope=x`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      GITHUB_WORKSPACE: ctx.tree,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    `${[
      'docker buildx build -f host/Dockerfile --target system-files --platform linux/arm64',
      `--output type=local,dest=${join(ctx.tree, 'arm64-assets')}`,
      '--cache-from type=gha,scope=x',
      ctx.tree,
    ].join(' ')}\n`,
  );
});

test.each(['Image-arm64', 'imp-system-arm64.squashfs'])(
  'it fails and names the asset when the build leaves no %s',
  async (missing) => {
    const ctx = setupTest();

    ctx.stubDocker(['Image-arm64', 'imp-system-arm64.squashfs'].filter((name) => name !== missing));

    const result = await $`bun ${ctx.scriptPath} arm64-assets`
      .env({
        ...process.env,
        PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
        GITHUB_WORKSPACE: ctx.tree,
      })
      .nothrow()
      .quiet();

    expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
      exitCode: 1,
      stdout: `::error::the build left no ${missing} in ${join(ctx.tree, 'arm64-assets')}\n`,
    });

    expect(existsSync(join(ctx.tree, 'arm64-assets'))).toBeTrue();
  },
);

test('it prints its usage and exits 2 when no output folder is named', async () => {
  const ctx = setupTest();

  const result = await $`bun ${ctx.scriptPath}`
    .env({ ...process.env, GITHUB_WORKSPACE: ctx.tree })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 2,
    stderr: 'usage: build-arm64-assets.ts <output folder> [buildx args...]\n',
  });
});

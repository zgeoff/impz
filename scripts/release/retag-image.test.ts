import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { $ } from 'bun';

function setupTest() {
  const built = `sha256:${'a'.repeat(64)}`;
  const other = `sha256:${'b'.repeat(64)}`;
  const directory = mkdtempSync(join(tmpdir(), 'imp-retag-image-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    built,
    other,
    directoryPath: directory,
    run: () =>
      $`bun ${join(import.meta.dir, 'retag-image.ts')}`
        .env({
          ...process.env,
          PATH: `${directory}:${process.env['PATH'] ?? ''}`,
          IMAGE: 'ghcr.io/zgeoff/imp-host',
          DIGEST: built,
          VERSION: '1.2.3',
        })
        .nothrow()
        .quiet(),
    readCalls: () => formatStubCalls(readStubCalls(directory)),
  };
}

test('it tags the built digest with the version when the registry lacks the tag', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [
      {
        args: ['buildx', 'imagetools', 'inspect'],
        exitCode: 1,
        stderr: 'ERROR: ghcr.io/zgeoff/imp-host:1.2.3: not found',
      },
      { args: ['buildx', 'imagetools', 'create'] },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);

  expect(ctx.readCalls()).toBe(
    [
      'docker buildx imagetools inspect ghcr.io/zgeoff/imp-host:1.2.3 --format {{.Manifest.Digest}}',
      `docker buildx imagetools create --prefer-index=false --tag ghcr.io/zgeoff/imp-host:1.2.3 ghcr.io/zgeoff/imp-host@${ctx.built}`,
      '',
    ].join('\n'),
  );
});

test('it leaves a version tag that names another digest, and stays green', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [{ args: ['buildx', 'imagetools', 'inspect'], stdout: `${ctx.other}\n` }],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain('it stays');
  expect(ctx.readCalls()).not.toContain('create');
});

test('it leaves a version tag that names the built digest already', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [{ args: ['buildx', 'imagetools', 'inspect'], stdout: `${ctx.built}\n` }],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readCalls()).not.toContain('create');
});

test('it fails, and tags nothing, when the registry refuses the lookup', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [{ args: ['buildx', 'imagetools', 'inspect'], exitCode: 1, stderr: 'denied' }],
  });

  const result = await ctx.run();

  expect(result.exitCode).not.toBe(0);
  expect(ctx.readCalls()).not.toContain('create');
});

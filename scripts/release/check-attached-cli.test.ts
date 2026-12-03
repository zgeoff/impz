import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStubBin } from '@zgeoff/testing/bin';
import { createTempDir } from '@zgeoff/testing/fs';
import { $ } from 'bun';

function setupTest() {
  const folder = createTempDir('imp-check-attached-cli');
  const workspace = join(folder.path, 'workspace');

  mkdirSync(join(workspace, 'dist'), { recursive: true });

  return {
    stubs: folder.path,
    writeRebuiltSums: (sums: string) => {
      writeFileSync(join(workspace, 'dist', 'SHA256SUMS'), sums);
    },
    run: () =>
      $`bun ${join(import.meta.dir, 'check-attached-cli.ts')}`
        .env({
          ...process.env,
          PATH: `${folder.path}:${process.env['PATH'] ?? ''}`,
          TAG: 'v1.2.3',
          GITHUB_WORKSPACE: workspace,
        })
        .nothrow()
        .quiet(),
  };
}

test('it passes when the rebuilt binaries match the attached ones', async () => {
  const ctx = setupTest();

  ctx.writeRebuiltSums('aaa  impz-linux-x64\nbbb  vmlinux\n');

  createStubBin(ctx.stubs, 'gh', {
    answers: [
      { args: ['release', 'view'], stdout: 'impz-linux-x64\nSHA256SUMS\n' },
      { args: ['release', 'download'], stdout: 'aaa  impz-linux-x64\n' },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
});

test('it passes when the release holds no SHA256SUMS yet', async () => {
  const ctx = setupTest();

  ctx.writeRebuiltSums('aaa  impz-linux-x64\n');

  createStubBin(ctx.stubs, 'gh', { answers: [{ args: ['release', 'view'], stdout: '' }] });

  const result = await ctx.run();

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout: 'v1.2.3 holds no SHA256SUMS yet; nothing to compare\n',
  });
});

test('it fails when the release holds a CLI binary but no SHA256SUMS', async () => {
  const ctx = setupTest();

  ctx.writeRebuiltSums('aaa  impz-linux-x64\n');

  createStubBin(ctx.stubs, 'gh', {
    answers: [{ args: ['release', 'view'], stdout: 'impz-linux-x64\n' }],
  });

  const result = await ctx.run();

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('holds CLI binaries but no SHA256SUMS');
});

test('it fails, naming the binary, when a rebuilt binary differs from the attached one', async () => {
  const ctx = setupTest();

  ctx.writeRebuiltSums('bbb  impz-linux-x64\n');

  createStubBin(ctx.stubs, 'gh', {
    answers: [
      { args: ['release', 'view'], stdout: 'impz-linux-x64\nSHA256SUMS\n' },
      { args: ['release', 'download'], stdout: 'aaa  impz-linux-x64\n' },
    ],
  });

  const result = await ctx.run();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: "this build of v1.2.3 differs from the release's attached impz-linux-x64\n",
  });
});

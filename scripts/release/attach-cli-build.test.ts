import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin } from '@zgeoff/testing/bin';
import { $ } from 'bun';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-attach-cli-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const cli = join(directory, 'cli');

  mkdirSync(cli);
  writeFileSync(join(cli, 'impz-linux-x64'), 'hello');

  writeFileSync(
    join(cli, 'SHA256SUMS'),
    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824  impz-linux-x64\n',
  );

  writeFileSync(join(directory, 'outputs'), '');

  return {
    directory,
    cli,
    run: () =>
      $`bun ${join(import.meta.dir, 'attach-cli-build.ts')}`
        .env({
          ...process.env,
          PATH: `${directory}:${process.env['PATH'] ?? ''}`,
          CLI_DIR: cli,
          REPOSITORY: 'zgeoff/impz',
          SHA: 'abc123',
          GITHUB_OUTPUT: join(directory, 'outputs'),
        })
        .nothrow()
        .quiet(),
    readOutputs: () => readFileSync(join(directory, 'outputs'), 'utf8'),
  };
}

test('it uploads the binaries, then SHA256SUMS, to the newest release when it tags the commit', async () => {
  const ctx = setupTest();

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      { args: ['release', 'view', '--repo'], stdout: 'v1.2.3\n' },
      { args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'abc123\n' },
      { args: ['release', 'view', 'v1.2.3'], stdout: 'vmlinux\n' },
      { args: ['release', 'upload'] },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readOutputs()).toBe('tagged=true\n');

  expect(gh.readCalls().map((call) => call.argv)).toStrictEqual([
    ['release', 'view', '--repo', 'zgeoff/impz', '--json', 'tagName', '--jq', '.tagName'],
    ['api', 'repos/zgeoff/impz/commits/v1.2.3', '--jq', '.sha'],
    [
      'release',
      'view',
      'v1.2.3',
      '--repo',
      'zgeoff/impz',
      '--json',
      'assets',
      '--jq',
      '.assets[].name',
    ],
    [
      'release',
      'upload',
      'v1.2.3',
      `${ctx.cli}/impz-linux-x64`,
      '--clobber',
      '--repo',
      'zgeoff/impz',
    ],
    ['release', 'upload', 'v1.2.3', `${ctx.cli}/SHA256SUMS`, '--clobber', '--repo', 'zgeoff/impz'],
  ]);
});

test('it uploads nothing to a release that has SHA256SUMS, and still reports it tagged', async () => {
  const ctx = setupTest();

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      { args: ['release', 'view', '--repo'], stdout: 'v1.2.3\n' },
      { args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'abc123\n' },
      { args: ['release', 'view', 'v1.2.3'], stdout: 'impz-linux-x64\nSHA256SUMS\n' },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readOutputs()).toBe('tagged=true\n');

  expect(gh.readCalls().map((call) => call.argv[1])).toStrictEqual([
    'view',
    'repos/zgeoff/impz/commits/v1.2.3',
    'view',
  ]);
});

test('it uploads nothing to a release that tags a later commit, as the run that merged it sees', async () => {
  const ctx = setupTest();

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      { args: ['release', 'view', '--repo'], stdout: 'v1.2.3\n' },
      { args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'def456\n' },
      { args: ['release', 'view', 'v1.2.3'], stdout: '' },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readOutputs()).toBe('tagged=false\n');
  expect(gh.readCalls().map((call) => call.argv[1])).not.toContain('upload');
});

test('it reports nothing tagged when the repository has no release', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directory, 'gh', {
    answers: [{ args: ['release', 'view', '--repo'], exitCode: 1, stderr: 'release not found' }],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readOutputs()).toBe('tagged=false\n');
});

test('it uploads nothing when a binary differs from its digest', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.cli, 'impz-linux-x64'), 'tampered');

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      { args: ['release', 'view', '--repo'], stdout: 'v1.2.3\n' },
      { args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'abc123\n' },
      { args: ['release', 'view', 'v1.2.3'], stdout: 'vmlinux\n' },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('impz-linux-x64 has the SHA-256');
  expect(gh.readCalls().map((call) => call.argv[1])).not.toContain('upload');
});

test('it fails when a release that tags another commit holds binaries without SHA256SUMS', async () => {
  const ctx = setupTest();

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      { args: ['release', 'view', '--repo'], stdout: 'v1.2.3\n' },
      { args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'def456\n' },
      { args: ['release', 'view', 'v1.2.3'], stdout: 'impz-linux-x64\n' },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('holds CLI binaries but no SHA256SUMS');
  expect(gh.readCalls().map((call) => call.argv[1])).not.toContain('upload');
});

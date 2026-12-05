import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin } from '@zgeoff/testing/bin';
import { $ } from 'bun';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-attach-release-assets-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const assets = join(directory, 'assets');

  mkdirSync(assets);
  writeFileSync(join(assets, 'impz-linux-x64'), 'hello');

  writeFileSync(
    join(assets, 'SHA256SUMS'),
    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824  impz-linux-x64\n',
  );

  writeFileSync(join(directory, 'outputs'), '');

  return {
    directory,
    assets,
    run: () =>
      $`bun ${join(import.meta.dir, 'attach-release-assets.ts')}`
        .env({
          ...process.env,
          PATH: `${directory}:${process.env['PATH'] ?? ''}`,
          ASSETS_DIR: assets,
          REPOSITORY: 'zgeoff/impz',
          SHA: 'abc123',
          TAG: 'v1.2.3',
          GITHUB_OUTPUT: join(directory, 'outputs'),
        })
        .nothrow()
        .quiet(),
    readOutputs: () => readFileSync(join(directory, 'outputs'), 'utf8'),
  };
}

test('it uploads the files, then SHA256SUMS, to its own release when that tags the commit', async () => {
  const ctx = setupTest();

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      { args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'abc123\n' },
      { args: ['release', 'view', 'v1.2.3'], stdout: 'vmlinux\n' },
      { args: ['release', 'upload'] },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readOutputs()).toBe('tagged=true\ntag=v1.2.3\nversion=1.2.3\n');

  expect(gh.readCalls().map((call) => call.argv)).toStrictEqual([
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
    ['release', 'upload', 'v1.2.3', `${ctx.assets}/impz-linux-x64`, '--repo', 'zgeoff/impz'],
    ['release', 'upload', 'v1.2.3', `${ctx.assets}/SHA256SUMS`, '--repo', 'zgeoff/impz'],
  ]);
});

test('it uploads only the names the release lacks, and never replaces one', async () => {
  const ctx = setupTest();

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      { args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'abc123\n' },
      { args: ['release', 'view', 'v1.2.3'], stdout: 'impz-linux-x64\n' },
      { args: ['release', 'upload'] },
    ],
  });

  const result = await ctx.run();

  const uploads = gh.readCalls().filter((call) => call.argv[1] === 'upload');

  expect(result.exitCode).toBe(0);

  expect(uploads.map((call) => call.argv)).toStrictEqual([
    ['release', 'upload', 'v1.2.3', `${ctx.assets}/SHA256SUMS`, '--repo', 'zgeoff/impz'],
  ]);

  expect(uploads.flatMap((call) => call.argv)).not.toContain('--clobber');
});

test('it uploads nothing to a release that holds every name, and still reports it tagged', async () => {
  const ctx = setupTest();

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      { args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'abc123\n' },
      { args: ['release', 'view', 'v1.2.3'], stdout: 'impz-linux-x64\nSHA256SUMS\n' },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readOutputs()).toBe('tagged=true\ntag=v1.2.3\nversion=1.2.3\n');

  expect(gh.readCalls().map((call) => call.argv[1])).toStrictEqual([
    'repos/zgeoff/impz/commits/v1.2.3',
    'view',
  ]);
});

test('it uploads nothing to a release that tags a later commit, as the run that merged it sees', async () => {
  const ctx = setupTest();

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      { args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'def456\n' },
      { args: ['release', 'view', 'v1.2.3'], stdout: '' },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readOutputs()).toStartWith('tagged=false\n');
  expect(gh.readCalls().map((call) => call.argv[1])).not.toContain('upload');
});

test('it does not read the release of another commit, whatever it holds', async () => {
  const ctx = setupTest();

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [{ args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'def456\n' }],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(gh.readCalls().map((call) => call.argv[0])).toStrictEqual(['api']);
});

test('it reports nothing tagged when its own tag does not exist', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directory, 'gh', {
    answers: [
      {
        args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'],
        exitCode: 1,
        stderr: 'gh: No commit found for SHA: v1.2.3 (HTTP 422)',
      },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(ctx.readOutputs()).toBe('tagged=false\n');
});

test('it fails, uploading nothing, when the lookup of its own tag fails', async () => {
  const ctx = setupTest();

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      {
        args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'],
        exitCode: 1,
        stderr: 'gh: Bad Gateway (HTTP 502)',
      },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('cannot read the commit of v1.2.3');
  expect(ctx.readOutputs()).toBe('');
  expect(gh.readCalls().map((call) => call.argv[1])).not.toContain('upload');
});

test('it uploads nothing when a file differs from its digest', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.assets, 'impz-linux-x64'), 'tampered');

  const gh = createStubBin(ctx.directory, 'gh', {
    answers: [
      { args: ['api', 'repos/zgeoff/impz/commits/v1.2.3'], stdout: 'abc123\n' },
      { args: ['release', 'view', 'v1.2.3'], stdout: 'vmlinux\n' },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('impz-linux-x64 has the SHA-256');
  expect(gh.readCalls().map((call) => call.argv[1])).not.toContain('upload');
});

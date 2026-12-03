import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin } from '@zgeoff/testing/bin';
import { $ } from 'bun';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-publish-client-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const client = join(directory, 'client');

  mkdirSync(client);
  writeFileSync(join(client, 'impz-client-8.19.0.tgz'), 'hello');

  writeFileSync(
    join(client, 'client.sha256'),
    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824  impz-client-8.19.0.tgz\n',
  );

  return {
    directory,
    client,
    run: () =>
      $`bun ${join(import.meta.dir, 'publish-client-package.ts')}`
        .env({
          ...process.env,
          PATH: `${directory}:${process.env['PATH'] ?? ''}`,
          CLIENT_DIR: client,
        })
        .nothrow()
        .quiet(),
  };
}

test('it publishes the tarball under latest when its version is the newest', async () => {
  const ctx = setupTest();

  const npm = createStubBin(ctx.directory, 'npm', {
    answers: [
      {
        args: ['view', '@impz/client@8.19.0', 'version'],
        exitCode: 1,
        stderr: 'npm error code E404',
      },
      { args: ['view', '@impz/client', 'dist-tags.latest'], stdout: '8.18.0\n' },
      { args: ['publish'] },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);

  expect(npm.readCalls().map((call) => call.argv)).toStrictEqual([
    ['view', '@impz/client@8.19.0', 'version'],
    ['view', '@impz/client', 'dist-tags.latest'],
    [
      'publish',
      `${ctx.client}/impz-client-8.19.0.tgz`,
      '--ignore-scripts',
      '--provenance',
      '--access',
      'public',
      '--tag',
      'latest',
    ],
  ]);
});

test('it publishes under previous a version older than npm latest', async () => {
  const ctx = setupTest();

  const npm = createStubBin(ctx.directory, 'npm', {
    answers: [
      {
        args: ['view', '@impz/client@8.19.0', 'version'],
        exitCode: 1,
        stderr: 'npm error code E404',
      },
      { args: ['view', '@impz/client', 'dist-tags.latest'], stdout: '8.20.0\n' },
      { args: ['publish'] },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(npm.readCalls().at(-1)?.argv.at(-1)).toBe('previous');
});

test('it publishes under latest when the package has no latest yet', async () => {
  const ctx = setupTest();

  const npm = createStubBin(ctx.directory, 'npm', {
    answers: [
      {
        args: ['view', '@impz/client@8.19.0', 'version'],
        exitCode: 1,
        stderr: 'npm error code E404',
      },
      { args: ['view', '@impz/client', 'dist-tags.latest'], stdout: '' },
      { args: ['publish'] },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(npm.readCalls().at(-1)?.argv.at(-1)).toBe('latest');
});

test('it publishes under latest when npm answers E404 for the package', async () => {
  const ctx = setupTest();

  const npm = createStubBin(ctx.directory, 'npm', {
    answers: [
      {
        args: ['view', '@impz/client@8.19.0', 'version'],
        exitCode: 1,
        stderr: 'npm error code E404',
      },
      {
        args: ['view', '@impz/client', 'dist-tags.latest'],
        exitCode: 1,
        stderr: 'npm error code E404',
      },
      { args: ['publish'] },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(npm.readCalls().at(-1)?.argv.at(-1)).toBe('latest');
});

test('it publishes nothing when it cannot read the latest version', async () => {
  const ctx = setupTest();

  const npm = createStubBin(ctx.directory, 'npm', {
    answers: [
      {
        args: ['view', '@impz/client@8.19.0', 'version'],
        exitCode: 1,
        stderr: 'npm error code E404',
      },
      {
        args: ['view', '@impz/client', 'dist-tags.latest'],
        exitCode: 1,
        stderr: 'npm error code ETIMEDOUT',
      },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('cannot read the latest @impz/client');
  expect(npm.readCalls().map((call) => call.argv[0])).not.toContain('publish');
});

test('it publishes nothing when npm has the version already', async () => {
  const ctx = setupTest();

  const npm = createStubBin(ctx.directory, 'npm', {
    answers: [{ args: ['view', '@impz/client@8.19.0', 'version'], stdout: '8.19.0\n' }],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);

  expect(npm.readCalls().map((call) => call.argv)).toStrictEqual([
    ['view', '@impz/client@8.19.0', 'version'],
  ]);
});

test('it publishes nothing when the tarball differs from its digest', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.client, 'impz-client-8.19.0.tgz'), 'tampered');

  const npm = createStubBin(ctx.directory, 'npm', { answers: [] });

  const result = await ctx.run();

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('impz-client-8.19.0.tgz has the SHA-256');
  expect(npm.readCalls()).toStrictEqual([]);
});

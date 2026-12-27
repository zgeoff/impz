import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { readStubCalls } from '@zgeoff/testing/bin';
import { $ } from 'bun';
import { createStubGhReleaseDownload } from '../src/test-utils/create-stub-gh-release-download';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-install-tool-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  mkdirSync(join(directory, 'temp'));
  writeFileSync(join(directory, 'path'), '');

  return {
    directoryPath: directory,
    runnerTemp: join(directory, 'temp'),
    githubPath: join(directory, 'path'),
    scriptPath: join(import.meta.dir, 'install-tool.ts'),
  };
}

test('it downloads the pinned pulumi release, and refuses a download that differs from its pinned sum', async () => {
  const ctx = setupTest();
  const release = join(ctx.directoryPath, 'tampered.tar.gz');

  writeFileSync(release, 'tampered');
  createStubGhReleaseDownload(ctx.directoryPath, { source: release });

  const result = await $`bun ${ctx.scriptPath} pulumi`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      RUNNER_TEMP: ctx.runnerTemp,
      GITHUB_PATH: ctx.githubPath,
    })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)),
    path: readFileSync(ctx.githubPath, 'utf8'),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: `pulumi 3.281.0 has sha256 ${new Bun.CryptoHasher('sha256').update('tampered').digest('hex')}, want 8518ab4ea43bc32825b4c618d80657e201258e16c32f98b745b51cf8ef28a8da\n`,
    calls: `gh release download v3.281.0 --repo pulumi/pulumi --pattern pulumi-v3.281.0-linux-x64.tar.gz --output ${join(ctx.runnerTemp, 'pulumi', 'download')} --clobber\n`,
    path: '',
  });
});

test('it reports a failed download after the diagnostic gh printed', async () => {
  const ctx = setupTest();
  const release = join(ctx.directoryPath, 'hadolint');

  writeFileSync(release, '#!/bin/sh\n');

  createStubGhReleaseDownload(ctx.directoryPath, {
    source: release,
    exitCode: 1,
    stderr: 'HTTP 504: Gateway Timeout',
  });

  const result = await $`bun ${ctx.scriptPath} hadolint`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      RUNNER_TEMP: ctx.runnerTemp,
      GITHUB_PATH: ctx.githubPath,
    })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    path: readFileSync(ctx.githubPath, 'utf8'),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: 'HTTP 504: Gateway Timeout\nhadolint v2.15.1: gh release download exited 1\n',
    path: '',
  });
});

test('it refuses a tool it does not pin, with its usage', async () => {
  const ctx = setupTest();

  const result = await $`bun ${ctx.scriptPath} eslint`
    .env({ ...process.env, RUNNER_TEMP: ctx.runnerTemp, GITHUB_PATH: ctx.githubPath })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 2,
    stdout: '',
    stderr: 'usage: install-tool.ts <zizmor|hadolint|pulumi>\n',
  });
});

test('it refuses a second tool, and installs nothing', async () => {
  const ctx = setupTest();

  const result = await $`bun ${ctx.scriptPath} zizmor hadolint`
    .env({ ...process.env, RUNNER_TEMP: ctx.runnerTemp, GITHUB_PATH: ctx.githubPath })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    path: readFileSync(ctx.githubPath, 'utf8'),
  }).toStrictEqual({
    exitCode: 2,
    stdout: '',
    stderr: 'usage: install-tool.ts <zizmor|hadolint|pulumi>\n',
    path: '',
  });
});

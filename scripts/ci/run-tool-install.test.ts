import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { readStubCalls } from '@zgeoff/testing/bin';
import { $ } from 'bun';
import { createStubGhReleaseDownload } from '../src/test-utils/create-stub-gh-release-download';
import { buildToolInstallDependencies } from './build-tool-install-dependencies.ts';
import { buildToolInstallPlan } from './build-tool-install-plan.ts';
import { runToolInstall } from './run-tool-install.ts';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-run-tool-install-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  mkdirSync(join(directory, 'temp'));
  mkdirSync(join(directory, 'release'));
  writeFileSync(join(directory, 'path'), '');

  return {
    directoryPath: directory,
    releasePath: join(directory, 'release'),
    runnerTemp: join(directory, 'temp'),
    githubPath: join(directory, 'path'),
    env: { PATH: `${directory}:${process.env['PATH'] ?? ''}`, GH_TOKEN: 'job-token' },
  };
}

test('it copies a bare binary into the shared bin, once its sum matches, and puts the bin on the PATH', async () => {
  const ctx = setupTest();
  const release = join(ctx.releasePath, 'tool');

  writeFileSync(release, '#!/bin/sh\n');
  createStubGhReleaseDownload(ctx.directoryPath, { source: release });

  const plan = buildToolInstallPlan(
    'tool',
    {
      repo: 'example/tool',
      version: 'v1.2.3',
      sha256: new Bun.CryptoHasher('sha256').update(readFileSync(release)).digest('hex'),
      tag: 'v1.2.3',
      asset: 'tool_linux_amd64',
      contents: { kind: 'binary' },
    },
    ctx.runnerTemp,
  );

  const outcome = await runToolInstall(plan, buildToolInstallDependencies(ctx.env, ctx.githubPath));

  expect({
    outcome,
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)),
    path: readFileSync(ctx.githubPath, 'utf8'),
    mode: statSync(join(ctx.runnerTemp, 'bin', 'tool')).mode & 0o777,
  }).toStrictEqual({
    outcome: { kind: 'installed' },
    calls: `gh release download v1.2.3 --repo example/tool --pattern tool_linux_amd64 --output ${join(ctx.runnerTemp, 'tool', 'download')} --clobber\n`,
    path: `${join(ctx.runnerTemp, 'bin')}\n`,
    mode: 0o755,
  });
});

test('it copies the binary from a release archive into the shared bin', async () => {
  const ctx = setupTest();
  const archive = join(ctx.directoryPath, 'tool.tar.gz');

  writeFileSync(join(ctx.releasePath, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(ctx.releasePath, 'README.md'), 'tool\n');

  await $`tar -czf ${archive} -C ${ctx.releasePath} tool README.md`.quiet();

  createStubGhReleaseDownload(ctx.directoryPath, { source: archive });

  const plan = buildToolInstallPlan(
    'tool',
    {
      repo: 'example/tool',
      version: '1.2.3',
      sha256: new Bun.CryptoHasher('sha256').update(readFileSync(archive)).digest('hex'),
      tag: 'v1.2.3',
      asset: 'tool.tar.gz',
      contents: { kind: 'archived-binary', member: 'tool' },
    },
    ctx.runnerTemp,
  );

  const outcome = await runToolInstall(plan, buildToolInstallDependencies(ctx.env, ctx.githubPath));

  expect({
    outcome,
    path: readFileSync(ctx.githubPath, 'utf8'),
    bin: readdirSync(join(ctx.runnerTemp, 'bin')),
    extracted: readdirSync(join(ctx.runnerTemp, 'tool', 'extracted')),
  }).toStrictEqual({
    outcome: { kind: 'installed' },
    path: `${join(ctx.runnerTemp, 'bin')}\n`,
    bin: ['tool'],
    extracted: ['tool'],
  });
});

test('it puts a folder release on the PATH whole, with nothing left from an earlier install', async () => {
  const ctx = setupTest();
  const archive = join(ctx.directoryPath, 'pulumi.tar.gz');
  const extracted = join(ctx.runnerTemp, 'pulumi', 'extracted', 'pulumi');

  mkdirSync(join(ctx.releasePath, 'pulumi'));
  writeFileSync(join(ctx.releasePath, 'pulumi', 'pulumi'), '#!/bin/sh\n', { mode: 0o755 });

  writeFileSync(join(ctx.releasePath, 'pulumi', 'pulumi-language-nodejs'), '#!/bin/sh\n', {
    mode: 0o755,
  });

  await $`tar -czf ${archive} -C ${ctx.releasePath} pulumi`.quiet();

  createStubGhReleaseDownload(ctx.directoryPath, { source: archive });
  mkdirSync(extracted, { recursive: true });
  writeFileSync(join(extracted, 'pulumi-language-dropped'), '#!/bin/sh\n', { mode: 0o755 });

  const plan = buildToolInstallPlan(
    'pulumi',
    {
      repo: 'pulumi/pulumi',
      version: '3.281.0',
      sha256: new Bun.CryptoHasher('sha256').update(readFileSync(archive)).digest('hex'),
      tag: 'v3.281.0',
      asset: 'pulumi-v3.281.0-linux-x64.tar.gz',
      contents: { kind: 'archived-folder', member: 'pulumi', binary: 'pulumi' },
    },
    ctx.runnerTemp,
  );

  const outcome = await runToolInstall(plan, buildToolInstallDependencies(ctx.env, ctx.githubPath));

  expect({
    outcome,
    path: readFileSync(ctx.githubPath, 'utf8'),
    folder: readdirSync(extracted).toSorted(),
    languageHostMode: statSync(join(extracted, 'pulumi-language-nodejs')).mode & 0o777,
    sharedBin: existsSync(join(ctx.runnerTemp, 'bin')),
  }).toStrictEqual({
    outcome: { kind: 'installed' },
    path: `${extracted}\n`,
    folder: ['pulumi', 'pulumi-language-nodejs'],
    languageHostMode: 0o755,
    sharedBin: false,
  });
});

test('it downloads with the job token, and runs the downloaded binary without it', async () => {
  const ctx = setupTest();
  const release = join(ctx.releasePath, 'tool');
  const seen = join(ctx.directoryPath, 'seen-token');

  writeFileSync(release, `#!/bin/sh\nprintf '%s' "\${GH_TOKEN-unset}" > ${seen}\n`);
  createStubGhReleaseDownload(ctx.directoryPath, { source: release, requiredToken: 'job-token' });

  const plan = buildToolInstallPlan(
    'tool',
    {
      repo: 'example/tool',
      version: 'v1.2.3',
      sha256: new Bun.CryptoHasher('sha256').update(readFileSync(release)).digest('hex'),
      tag: 'v1.2.3',
      asset: 'tool_linux_amd64',
      contents: { kind: 'binary' },
    },
    ctx.runnerTemp,
  );

  const outcome = await runToolInstall(plan, buildToolInstallDependencies(ctx.env, ctx.githubPath));

  expect({ outcome, seenByBinary: readFileSync(seen, 'utf8') }).toStrictEqual({
    outcome: { kind: 'installed' },
    seenByBinary: 'unset',
  });
});

test('it installs nothing from a download whose sum differs from the pinned one', async () => {
  const ctx = setupTest();
  const release = join(ctx.releasePath, 'tool');

  writeFileSync(release, '#!/bin/sh\necho tampered\n');
  createStubGhReleaseDownload(ctx.directoryPath, { source: release });

  const plan = buildToolInstallPlan(
    'tool',
    {
      repo: 'example/tool',
      version: 'v1.2.3',
      sha256: '0'.repeat(64),
      tag: 'v1.2.3',
      asset: 'tool_linux_amd64',
      contents: { kind: 'binary' },
    },
    ctx.runnerTemp,
  );

  const outcome = await runToolInstall(plan, buildToolInstallDependencies(ctx.env, ctx.githubPath));

  expect({
    outcome,
    installed: existsSync(join(ctx.runnerTemp, 'bin', 'tool')),
    path: readFileSync(ctx.githubPath, 'utf8'),
  }).toStrictEqual({
    outcome: {
      kind: 'sum-mismatch',
      sha256: new Bun.CryptoHasher('sha256').update(readFileSync(release)).digest('hex'),
    },
    installed: false,
    path: '',
  });
});

test('it installs nothing when the download fails, even after writing the right bytes', async () => {
  const ctx = setupTest();
  const release = join(ctx.releasePath, 'tool');

  writeFileSync(release, '#!/bin/sh\n');
  createStubGhReleaseDownload(ctx.directoryPath, { source: release, exitCode: 1 });

  const plan = buildToolInstallPlan(
    'tool',
    {
      repo: 'example/tool',
      version: 'v1.2.3',
      sha256: new Bun.CryptoHasher('sha256').update(readFileSync(release)).digest('hex'),
      tag: 'v1.2.3',
      asset: 'tool_linux_amd64',
      contents: { kind: 'binary' },
    },
    ctx.runnerTemp,
  );

  const outcome = await runToolInstall(plan, buildToolInstallDependencies(ctx.env, ctx.githubPath));

  expect({
    outcome,
    installed: existsSync(join(ctx.runnerTemp, 'bin', 'tool')),
    path: readFileSync(ctx.githubPath, 'utf8'),
  }).toStrictEqual({
    outcome: { kind: 'command-failed', command: 'gh release download', exitCode: 1 },
    installed: false,
    path: '',
  });
});

test('it leaves the PATH alone when the downloaded binary fails its version probe', async () => {
  const ctx = setupTest();
  const release = join(ctx.releasePath, 'tool');

  writeFileSync(release, '#!/bin/sh\nexit 3\n');
  createStubGhReleaseDownload(ctx.directoryPath, { source: release });

  const plan = buildToolInstallPlan(
    'tool',
    {
      repo: 'example/tool',
      version: 'v1.2.3',
      sha256: new Bun.CryptoHasher('sha256').update(readFileSync(release)).digest('hex'),
      tag: 'v1.2.3',
      asset: 'tool_linux_amd64',
      contents: { kind: 'binary' },
    },
    ctx.runnerTemp,
  );

  const outcome = await runToolInstall(plan, buildToolInstallDependencies(ctx.env, ctx.githubPath));

  expect({ outcome, path: readFileSync(ctx.githubPath, 'utf8') }).toStrictEqual({
    outcome: { kind: 'command-failed', command: 'tool --version', exitCode: 3 },
    path: '',
  });
});

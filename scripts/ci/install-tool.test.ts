import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

test('it installs a tool released as a bare binary, once its sum matches, and puts it on the PATH', async () => {
  const ctx = setupTest();
  const release = join(ctx.directoryPath, 'shfmt');
  const binary = '#!/bin/sh\necho v3.14.1\n';

  writeFileSync(release, binary);
  createStubGhReleaseDownload(ctx.directoryPath, { source: release });

  const result = await $`bun ${ctx.scriptPath} shfmt`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      SHFMT_VERSION: 'v3.14.1',
      SHFMT_SHA256: new Bun.CryptoHasher('sha256').update(binary).digest('hex'),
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
    exitCode: 0,
    stdout: 'v3.14.1\n',
    stderr: '',
    calls: `gh release download v3.14.1 --repo mvdan/sh --pattern shfmt_v3.14.1_linux_amd64 --output ${join(ctx.runnerTemp, 'shfmt', 'download')} --clobber\n`,
    path: `${join(ctx.runnerTemp, 'bin')}\n`,
  });
});

test('it installs a tool from its release archive', async () => {
  const ctx = setupTest();
  const archive = join(ctx.directoryPath, 'actionlint.tar.gz');

  mkdirSync(join(ctx.directoryPath, 'release'));

  writeFileSync(join(ctx.directoryPath, 'release', 'actionlint'), '#!/bin/sh\necho 1.7.12\n', {
    mode: 0o755,
  });

  writeFileSync(join(ctx.directoryPath, 'release', 'README.md'), 'actionlint\n');

  await $`tar -czf ${archive} -C ${join(ctx.directoryPath, 'release')} actionlint README.md`.quiet();

  createStubGhReleaseDownload(ctx.directoryPath, { source: archive });

  const result = await $`bun ${ctx.scriptPath} actionlint`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      ACTIONLINT_VERSION: '1.7.12',
      ACTIONLINT_SHA256: new Bun.CryptoHasher('sha256').update(readFileSync(archive)).digest('hex'),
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
    exitCode: 0,
    stdout: '1.7.12\n',
    stderr: '',
    calls: `gh release download v1.7.12 --repo rhysd/actionlint --pattern actionlint_1.7.12_linux_amd64.tar.gz --output ${join(ctx.runnerTemp, 'actionlint', 'download')} --clobber\n`,
    path: `${join(ctx.runnerTemp, 'bin')}\n`,
  });
});

test('it puts the whole folder of a tool released as a folder of binaries on the PATH', async () => {
  const ctx = setupTest();
  const archive = join(ctx.directoryPath, 'pulumi.tar.gz');

  mkdirSync(join(ctx.directoryPath, 'release', 'pulumi'), { recursive: true });

  writeFileSync(
    join(ctx.directoryPath, 'release', 'pulumi', 'pulumi'),
    '#!/bin/sh\necho v3.281.0\n',
    {
      mode: 0o755,
    },
  );

  writeFileSync(
    join(ctx.directoryPath, 'release', 'pulumi', 'pulumi-language-nodejs'),
    '#!/bin/sh\n',
    {
      mode: 0o755,
    },
  );

  await $`tar -czf ${archive} -C ${join(ctx.directoryPath, 'release')} pulumi`.quiet();

  createStubGhReleaseDownload(ctx.directoryPath, { source: archive });

  const result = await $`bun ${ctx.scriptPath} pulumi`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      PULUMI_VERSION: '3.281.0',
      PULUMI_SHA256: new Bun.CryptoHasher('sha256').update(readFileSync(archive)).digest('hex'),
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
    languageHostMode:
      statSync(join(ctx.runnerTemp, 'pulumi', 'pulumi', 'pulumi-language-nodejs')).mode & 0o777,
    sharedBin: existsSync(join(ctx.runnerTemp, 'bin')),
  }).toStrictEqual({
    exitCode: 0,
    stdout: 'v3.281.0\n',
    stderr: '',
    calls: `gh release download v3.281.0 --repo pulumi/pulumi --pattern pulumi-v3.281.0-linux-x64.tar.gz --output ${join(ctx.runnerTemp, 'pulumi', 'download')} --clobber\n`,
    path: `${join(ctx.runnerTemp, 'pulumi', 'pulumi')}\n`,
    languageHostMode: 0o755,
    sharedBin: false,
  });
});

test('it runs the downloaded binary without the job token', async () => {
  const ctx = setupTest();
  const release = join(ctx.directoryPath, 'hadolint');
  const binary = `#!/bin/sh\necho "token=\${GH_TOKEN-unset}"\n`;

  writeFileSync(release, binary);
  createStubGhReleaseDownload(ctx.directoryPath, { source: release });

  const result = await $`bun ${ctx.scriptPath} hadolint`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      GH_TOKEN: 'job-token',
      HADOLINT_VERSION: 'v2.15.1',
      HADOLINT_SHA256: new Bun.CryptoHasher('sha256').update(binary).digest('hex'),
      RUNNER_TEMP: ctx.runnerTemp,
      GITHUB_PATH: ctx.githubPath,
    })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    stdout: 'token=unset\n',
    stderr: '',
  });
});

test('it installs nothing from a download whose sum differs from the pinned one', async () => {
  const ctx = setupTest();
  const release = join(ctx.directoryPath, 'hadolint');
  const binary = '#!/bin/sh\necho tampered\n';

  writeFileSync(release, binary);
  createStubGhReleaseDownload(ctx.directoryPath, { source: release });

  const result = await $`bun ${ctx.scriptPath} hadolint`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      HADOLINT_VERSION: 'v2.15.1',
      HADOLINT_SHA256: '0'.repeat(64),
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
    installed: existsSync(join(ctx.runnerTemp, 'bin', 'hadolint')),
    path: readFileSync(ctx.githubPath, 'utf8'),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: `hadolint v2.15.1 has sha256 ${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}, want ${'0'.repeat(64)}\n`,
    calls: `gh release download v2.15.1 --repo hadolint/hadolint --pattern hadolint-linux-x86_64 --output ${join(ctx.runnerTemp, 'hadolint', 'download')} --clobber\n`,
    installed: false,
    path: '',
  });
});

test('it installs nothing when the download fails, even after writing the right bytes', async () => {
  const ctx = setupTest();
  const release = join(ctx.directoryPath, 'shfmt');
  const binary = '#!/bin/sh\necho v3.14.1\n';

  writeFileSync(release, binary);
  createStubGhReleaseDownload(ctx.directoryPath, { source: release, exitCode: 1 });

  const result = await $`bun ${ctx.scriptPath} shfmt`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      SHFMT_VERSION: 'v3.14.1',
      SHFMT_SHA256: new Bun.CryptoHasher('sha256').update(binary).digest('hex'),
      RUNNER_TEMP: ctx.runnerTemp,
      GITHUB_PATH: ctx.githubPath,
    })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)),
    installed: existsSync(join(ctx.runnerTemp, 'bin', 'shfmt')),
    path: readFileSync(ctx.githubPath, 'utf8'),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    calls: `gh release download v3.14.1 --repo mvdan/sh --pattern shfmt_v3.14.1_linux_amd64 --output ${join(ctx.runnerTemp, 'shfmt', 'download')} --clobber\n`,
    installed: false,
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
    stderr: 'usage: install-tool.ts <shellcheck|shfmt|actionlint|zizmor|hadolint|pulumi>\n',
  });
});

test('it refuses a second tool, and installs nothing', async () => {
  const ctx = setupTest();

  const result = await $`bun ${ctx.scriptPath} shellcheck shfmt`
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
    stderr: 'usage: install-tool.ts <shellcheck|shfmt|actionlint|zizmor|hadolint|pulumi>\n',
    path: '',
  });
});

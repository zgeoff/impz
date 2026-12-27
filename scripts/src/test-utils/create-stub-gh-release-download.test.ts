import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { readStubCalls } from '@zgeoff/testing/bin';
import { createStubGhReleaseDownload } from './create-stub-gh-release-download';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-stub-gh-release-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { directoryPath: directory };
}

test('it writes the source file to the path after --output and exits 0', () => {
  const ctx = setupTest();
  const source = join(ctx.directoryPath, 'lint.tar.gz');
  const output = join(ctx.directoryPath, 'download');

  writeFileSync(source, 'archive');
  createStubGhReleaseDownload(ctx.directoryPath, { source });

  const result = Bun.spawnSync([
    join(ctx.directoryPath, 'gh'),
    'release',
    'download',
    'v1.2.3',
    '--repo',
    'example/lint',
    '--pattern',
    'lint_1.2.3_linux_amd64.tar.gz',
    '--output',
    output,
  ]);

  expect(result.exitCode).toBe(0);
  expect(readFileSync(output, 'utf8')).toBe('archive');
});

test('it writes what it had and exits with the code it was given for a failed download', () => {
  const ctx = setupTest();
  const source = join(ctx.directoryPath, 'partial');
  const output = join(ctx.directoryPath, 'download');

  writeFileSync(source, 'partial');
  createStubGhReleaseDownload(ctx.directoryPath, { source, exitCode: 1 });

  const result = Bun.spawnSync([
    join(ctx.directoryPath, 'gh'),
    'release',
    'download',
    'v1.2.3',
    '--output',
    output,
  ]);

  expect(result.exitCode).toBe(1);
  expect(readFileSync(output, 'utf8')).toBe('partial');
});

test('it prints the diagnostic it was given on stderr', () => {
  const ctx = setupTest();
  const source = join(ctx.directoryPath, 'partial');

  writeFileSync(source, 'partial');
  createStubGhReleaseDownload(ctx.directoryPath, { source, exitCode: 1, stderr: 'HTTP 504' });

  const result = Bun.spawnSync([
    join(ctx.directoryPath, 'gh'),
    'release',
    'download',
    'v1.2.3',
    '--output',
    join(ctx.directoryPath, 'download'),
  ]);

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'HTTP 504\n',
  });
});

test.each([
  ['no token', {}],
  ['another token', { GH_TOKEN: 'other-token' }],
])('it writes nothing and exits 4 with %s when it requires the job token', (_label, tokenEnv) => {
  const ctx = setupTest();
  const source = join(ctx.directoryPath, 'lint');
  const output = join(ctx.directoryPath, 'download');

  writeFileSync(source, 'binary');
  createStubGhReleaseDownload(ctx.directoryPath, { source, requiredToken: 'job-token' });

  const result = Bun.spawnSync(
    [join(ctx.directoryPath, 'gh'), 'release', 'download', 'v1.2.3', '--output', output],
    { env: { PATH: process.env['PATH'] ?? '', ...tokenEnv } },
  );

  expect({
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    written: existsSync(output),
  }).toStrictEqual({
    exitCode: 4,
    stderr: 'gh: GH_TOKEN is not the job token\n',
    written: false,
  });
});

test('it downloads when it is given the token it requires', () => {
  const ctx = setupTest();
  const source = join(ctx.directoryPath, 'lint');
  const output = join(ctx.directoryPath, 'download');

  writeFileSync(source, 'binary');
  createStubGhReleaseDownload(ctx.directoryPath, { source, requiredToken: 'job-token' });

  const result = Bun.spawnSync(
    [join(ctx.directoryPath, 'gh'), 'release', 'download', 'v1.2.3', '--output', output],
    { env: { PATH: process.env['PATH'] ?? '', GH_TOKEN: 'job-token' } },
  );

  expect({ exitCode: result.exitCode, written: readFileSync(output, 'utf8') }).toStrictEqual({
    exitCode: 0,
    written: 'binary',
  });
});

test.each([
  ['a command other than release download', ['repo', 'clone', 'example/lint']],
  ['a release download without --output', ['release', 'download', 'v1.2.3']],
])('it fails as a usage error for %s', (_label, args) => {
  const ctx = setupTest();
  const source = join(ctx.directoryPath, 'lint');

  writeFileSync(source, 'binary');
  createStubGhReleaseDownload(ctx.directoryPath, { source });

  expect(Bun.spawnSync([join(ctx.directoryPath, 'gh'), ...args]).exitCode).toBe(2);
});

test('it logs each call with its arguments', () => {
  const ctx = setupTest();
  const source = join(ctx.directoryPath, 'lint');

  writeFileSync(source, 'binary');
  createStubGhReleaseDownload(ctx.directoryPath, { source });

  Bun.spawnSync([
    join(ctx.directoryPath, 'gh'),
    'release',
    'download',
    'v1.2.3',
    '--output',
    join(ctx.directoryPath, 'out'),
  ]);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    `gh release download v1.2.3 --output ${ctx.directoryPath}/out\n`,
  );
});

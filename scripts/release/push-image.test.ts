import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { $ } from 'bun';
import { buildStubPushDocker } from '../src/test-utils/build-stub-push-docker';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-push-image-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  writeFileSync(join(directory, 'outputs'), '');

  return {
    directoryPath: directory,
    outputs: join(directory, 'outputs'),
    scriptPath: join(import.meta.dir, 'push-image.ts'),
  };
}

test('it pushes a release under its version and outputs the digest the registry gives', async () => {
  const ctx = setupTest();
  const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ inspected: digest }),
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-host',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: '2.0.1',
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);
  expect(readFileSync(ctx.outputs, 'utf8')).toBe(`digest=${digest}\n`);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'docker push ghcr.io/zgeoff/imp-host:2.0.1',
      'docker buildx imagetools inspect ghcr.io/zgeoff/imp-host:2.0.1 --format {{.Manifest.Digest}}',
      '',
    ].join('\n'),
  );
});

test('it tags a dry run under its push tag before it pushes', async () => {
  const ctx = setupTest();
  const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ inspected: digest }),
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-host',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: 'dryrun-0123456789ab',
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      'docker tag ghcr.io/zgeoff/imp-host:2.0.1 ghcr.io/zgeoff/imp-host:dryrun-0123456789ab',
      'docker push ghcr.io/zgeoff/imp-host:dryrun-0123456789ab',
      'docker buildx imagetools inspect ghcr.io/zgeoff/imp-host:dryrun-0123456789ab --format {{.Manifest.Digest}}',
      '',
    ].join('\n'),
  );
});

test('it fails, outputting no digest, when the registry gives no valid digest', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ inspected: '<no value>' }),
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: '2.0.1',
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 1,
    stdout:
      '::error::the registry gave no valid digest for ghcr.io/zgeoff/imp-base:2.0.1: <no value>\n',
  });

  expect(readFileSync(ctx.outputs, 'utf8')).toBe('');
});

test('it fails, outputting nothing, when the push fails', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({
      inspected: `sha256:${'0123456789abcdef'.repeat(4)}`,
      isPushRefused: true,
    }),
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-host',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: '2.0.1',
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(1);
  expect(readFileSync(ctx.outputs, 'utf8')).toBe('');

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    'docker push ghcr.io/zgeoff/imp-host:2.0.1\n',
  );
});

test('it writes the digest to DIGEST_FILE when the step sets one', async () => {
  const ctx = setupTest();
  const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;
  const digestFile = join(ctx.directoryPath, 'x86_64');

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ inspected: digest }),
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      BUILT_TAG: '2.0.1-x86_64',
      PUSH_TAG: '2.0.1-x86_64',
      GITHUB_OUTPUT: ctx.outputs,
      DIGEST_FILE: digestFile,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);
  expect(readFileSync(digestFile, 'utf8')).toBe(`${digest}\n`);
});

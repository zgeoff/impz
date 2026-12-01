import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { $ } from 'bun';

function setupTest() {
  const x86_64 = `sha256:${'a'.repeat(64)}`;
  const arm64 = `sha256:${'b'.repeat(64)}`;
  const indexDigest = `sha256:${'c'.repeat(64)}`;
  const directory = mkdtempSync(join(tmpdir(), 'imp-join-base-index-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  mkdirSync(join(directory, 'digests'));
  writeFileSync(join(directory, 'outputs'), '');

  return {
    x86_64,
    arm64,
    indexDigest,
    directoryPath: directory,
    digestsDir: join(directory, 'digests'),
    outputs: join(directory, 'outputs'),
    scriptPath: join(import.meta.dir, 'join-base-index.ts'),
    stubDocker: (rawIndex: string) => {
      createStubBin(directory, 'docker', {
        script: `#!/bin/bash
case "$*" in
  *"--raw"*) printf '%s\\n' ${formatShellWord(rawIndex)} ;;
  *"--format"*) printf '%s\\n' ${formatShellWord(indexDigest)} ;;
esac
exit 0`,
      });
    },
  };
}

test('it joins the two checked digests into one index under the tag and outputs its digest', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.digestsDir, 'x86_64'), `${ctx.x86_64}\n`);
  writeFileSync(join(ctx.digestsDir, 'arm64'), `${ctx.arm64}\n`);

  ctx.stubDocker(
    JSON.stringify({
      manifests: [
        { digest: ctx.x86_64, platform: { architecture: 'amd64' } },
        { digest: ctx.arm64, platform: { architecture: 'arm64' } },
      ],
    }),
  );

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      PUSH_TAG: '2.0.1',
      DIGESTS_DIR: ctx.digestsDir,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);
  expect(readFileSync(ctx.outputs, 'utf8')).toBe(`digest=${ctx.indexDigest}\n`);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      `docker buildx imagetools create --tag ghcr.io/zgeoff/imp-base:2.0.1 ghcr.io/zgeoff/imp-base@${ctx.x86_64} ghcr.io/zgeoff/imp-base@${ctx.arm64}`,
      'docker buildx imagetools inspect ghcr.io/zgeoff/imp-base:2.0.1 --raw',
      'docker buildx imagetools inspect ghcr.io/zgeoff/imp-base:2.0.1 --format {{.Manifest.Digest}}',
      '',
    ].join('\n'),
  );
});

test('it fails, outputting no digest, when the registry index is not the checked images', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.digestsDir, 'x86_64'), `${ctx.x86_64}\n`);
  writeFileSync(join(ctx.digestsDir, 'arm64'), `${ctx.arm64}\n`);

  ctx.stubDocker(
    JSON.stringify({ manifests: [{ digest: ctx.x86_64, platform: { architecture: 'amd64' } }] }),
  );

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      PUSH_TAG: '2.0.1',
      DIGESTS_DIR: ctx.digestsDir,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(1);

  expect(result.stdout.toString()).toStartWith(
    '::error::ghcr.io/zgeoff/imp-base:2.0.1 is not the index of the checked images: the index holds [amd64 ',
  );

  expect(readFileSync(ctx.outputs, 'utf8')).toBe('');
});

test('it fails and joins nothing when one architecture left no digest', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.digestsDir, 'x86_64'), `${ctx.x86_64}\n`);

  ctx.stubDocker('{}');

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      PUSH_TAG: '2.0.1',
      DIGESTS_DIR: ctx.digestsDir,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(1);
  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});

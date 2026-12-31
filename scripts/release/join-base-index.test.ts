import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { $ } from 'bun';
import { buildMockBaseIndex } from '../src/test-utils/build-mock-base-index';

interface StubIndex {
  // what the registry would hold after the join, which --dry-run and --raw print
  readonly raw: string;

  // the digest the tag has after the join
  readonly digest: string;
}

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
    stubDocker: (index: StubIndex) => {
      createStubBin(directory, 'docker', {
        script: `#!/bin/bash
case "$*" in
  *"--dry-run"*) printf '%s\\n' ${formatShellWord(index.raw)} ;;
  *"--raw"*) printf '%s\\n' ${formatShellWord(index.raw)} ;;
  *"--format"*) printf '%s\\n' ${formatShellWord(index.digest)} ;;
esac
exit 0`,
      });
    },
    runScript: () =>
      $`bun ${join(import.meta.dir, 'join-base-index.ts')}`
        .env({
          ...process.env,
          PATH: `${directory}:${process.env['PATH'] ?? ''}`,
          IMAGE: 'ghcr.io/zgeoff/imp-base',
          PUSH_TAG: '2.0.1',
          DIGESTS_DIR: join(directory, 'digests'),
          GITHUB_OUTPUT: join(directory, 'outputs'),
          INSPECT_RETRY_SECONDS: '0',
        })
        .nothrow()
        .quiet(),
  };
}

test('it checks the index the join would make, then joins the two checked digests and outputs its digest', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.digestsDir, 'x86_64'), `${ctx.x86_64}\n`);
  writeFileSync(join(ctx.digestsDir, 'arm64'), `${ctx.arm64}\n`);

  ctx.stubDocker({
    raw: buildMockBaseIndex([
      { digest: ctx.x86_64, arch: 'amd64' },
      { digest: ctx.arm64, arch: 'arm64' },
    ]),
    digest: ctx.indexDigest,
  });

  const result = await ctx.runScript();

  expect(result.exitCode).toBe(0);
  expect(readFileSync(ctx.outputs, 'utf8')).toBe(`digest=${ctx.indexDigest}\n`);

  const sources = `ghcr.io/zgeoff/imp-base@${ctx.x86_64} ghcr.io/zgeoff/imp-base@${ctx.arm64}`;

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    [
      `docker buildx imagetools create --dry-run --tag ghcr.io/zgeoff/imp-base:2.0.1 ${sources}`,
      `docker buildx imagetools create --tag ghcr.io/zgeoff/imp-base:2.0.1 ${sources}`,
      'docker buildx imagetools inspect ghcr.io/zgeoff/imp-base:2.0.1 --format {{.Manifest.Digest}}',
      'docker buildx imagetools inspect ghcr.io/zgeoff/imp-base:2.0.1 --raw',
      '',
    ].join('\n'),
  );
});

test.each([
  ['an image no runner checked', [{ digest: `sha256:${'d'.repeat(64)}`, arch: 'arm64' }]],
  ['only the x86_64 image', []],
  [
    'an arm64 image for windows',
    [{ digest: `sha256:${'b'.repeat(64)}`, os: 'windows', arch: 'arm64' }],
  ],
] as const)(
  'it fails before it moves the tag when the index it would make holds %s',
  async (_label, rest) => {
    const ctx = setupTest();

    writeFileSync(join(ctx.digestsDir, 'x86_64'), `${ctx.x86_64}\n`);
    writeFileSync(join(ctx.digestsDir, 'arm64'), `${ctx.arm64}\n`);

    ctx.stubDocker({
      raw: buildMockBaseIndex([{ digest: ctx.x86_64, arch: 'amd64' }, ...rest]),
      digest: ctx.indexDigest,
    });

    const result = await ctx.runScript();

    expect(result.exitCode).toBe(1);

    expect(result.stdout.toString()).toStartWith(
      '::error::ghcr.io/zgeoff/imp-base:2.0.1 would not be the index of the checked images: the index holds [linux/amd64 ',
    );

    expect(readFileSync(ctx.outputs, 'utf8')).toBe('');

    expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
      `docker buildx imagetools create --dry-run --tag ghcr.io/zgeoff/imp-base:2.0.1 ghcr.io/zgeoff/imp-base@${ctx.x86_64} ghcr.io/zgeoff/imp-base@${ctx.arm64}\n`,
    );
  },
);

test.each([
  [
    'outputs the digest after it reads the tag again when the registry answers "not found" for it at first',
    'ERROR: $4: not found',
    0,
    `digest=sha256:${'c'.repeat(64)}\n`,
  ],
  [
    'fails without reading the tag again when the registry refuses the read',
    'ERROR: unexpected status: 401 Unauthorized',
    1,
    '',
  ],
] as const)('it %s just after the join', async (_label, firstError, exitCode, outputs) => {
  const ctx = setupTest();

  writeFileSync(join(ctx.digestsDir, 'x86_64'), `${ctx.x86_64}\n`);
  writeFileSync(join(ctx.digestsDir, 'arm64'), `${ctx.arm64}\n`);

  const raw = buildMockBaseIndex([
    { digest: ctx.x86_64, arch: 'amd64' },
    { digest: ctx.arm64, arch: 'arm64' },
  ]);

  const missedPath = formatShellWord(join(ctx.directoryPath, 'missed'));

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash
case "$*" in
  *"--dry-run"*) printf '%s\\n' ${formatShellWord(raw)} ;;
  *"inspect"*)
    if [ ! -e ${missedPath} ]; then
      touch ${missedPath}
      echo "${firstError}" >&2
      exit 1
    fi
    case "$*" in
      *"--raw"*) printf '%s\\n' ${formatShellWord(raw)} ;;
      *) printf '%s\\n' ${formatShellWord(ctx.indexDigest)} ;;
    esac ;;
esac
exit 0`,
  });

  const result = await ctx.runScript();

  expect({
    exitCode: result.exitCode,
    outputs: readFileSync(ctx.outputs, 'utf8'),
  }).toStrictEqual({ exitCode, outputs });
});

test('it fails and joins nothing when one architecture left no digest', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.digestsDir, 'x86_64'), `${ctx.x86_64}\n`);

  ctx.stubDocker({ raw: '{}', digest: ctx.indexDigest });

  const result = await ctx.runScript();

  expect(result.exitCode).toBe(1);
  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});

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

test('it pushes a release under its version and outputs the digest the push printed', async () => {
  const ctx = setupTest();
  const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ pushed: `2.0.1: digest: ${digest} size: 1573` }),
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
    ['docker push ghcr.io/zgeoff/imp-host:2.0.1', ''].join('\n'),
  );
});

test('it tags a dry run under its push tag before it pushes', async () => {
  const ctx = setupTest();
  const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ pushed: `2.0.1: digest: ${digest} size: 1573` }),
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
      '',
    ].join('\n'),
  );
});

test('it fails, outputting no digest, when the push prints no digest', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ pushed: 'the push refers to a repository' }),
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
    stdout: expect.stringContaining(
      '::error::the push of ghcr.io/zgeoff/imp-base:2.0.1 printed no digest\n',
    ),
  });

  expect(readFileSync(ctx.outputs, 'utf8')).toBe('');
});

test('it pushes again after a push that fails, and outputs the digest', async () => {
  const ctx = setupTest();
  const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [
      { args: ['push'], exitCode: 1, stderr: 'unknown blob\n' },
      { args: ['push'], stdout: `2.0.1: digest: ${digest} size: 1573\n` },
    ],
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: '2.0.1',
      GITHUB_OUTPUT: ctx.outputs,
      PUSH_RETRY_SECONDS: '0',
    })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    outputs: readFileSync(ctx.outputs, 'utf8'),
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)),
  }).toStrictEqual({
    exitCode: 0,
    stdout: [
      '::warning::try 1 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 1 of 3 with no new layer pushed: unknown blob',
      `2.0.1: digest: ${digest} size: 1573`,
      '',
    ].join('\n'),
    stderr: 'unknown blob\n',
    outputs: `digest=${digest}\n`,
    calls: 'docker push ghcr.io/zgeoff/imp-base:2.0.1\n'.repeat(2),
  });
});

test('it fails with the last error, outputting nothing, when every try fails', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [
      { args: ['push'], exitCode: 1, stderr: 'unknown blob\n' },
      { args: ['push'], exitCode: 1, stderr: 'received unexpected HTTP status:\r502\n' },
      { args: ['push'], exitCode: 1, stderr: 'unexpected EOF\n' },
    ],
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: '2.0.1',
      GITHUB_OUTPUT: ctx.outputs,
      PUSH_RETRY_SECONDS: '0',
    })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    outputs: readFileSync(ctx.outputs, 'utf8'),
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)),
  }).toStrictEqual({
    exitCode: 1,
    stdout: [
      '::warning::try 1 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 1 of 3 with no new layer pushed: unknown blob',
      '::warning::try 2 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 2 of 3 with no new layer pushed: received unexpected HTTP status: 502',
      '::warning::try 3 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 3 of 3 with no new layer pushed: unexpected EOF',
      '::error::the push of ghcr.io/zgeoff/imp-base:2.0.1 failed: unexpected EOF',
      '',
    ].join('\n'),
    stderr: 'unknown blob\nreceived unexpected HTTP status:\r502\nunexpected EOF\n',
    outputs: '',
    calls: 'docker push ghcr.io/zgeoff/imp-base:2.0.1\n'.repeat(3),
  });
});

test('it keeps pushing while each failed try pushes a layer, and outputs the digest', async () => {
  const ctx = setupTest();
  const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [
      {
        args: ['push'],
        exitCode: 1,
        stdout: 'a8c8440ea40b: Preparing\n',
        stderr: 'unknown blob\n',
      },
      { args: ['push'], exitCode: 1, stdout: 'a8c8440ea40b: Pushed\n', stderr: 'unknown blob\n' },
      { args: ['push'], exitCode: 1, stdout: '618263730d05: Pushed\n', stderr: 'unknown blob\n' },
      { args: ['push'], exitCode: 1, stdout: 'e7ecced4293b: Pushed\n', stderr: 'unknown blob\n' },
      { args: ['push'], stdout: `2.0.1: digest: ${digest} size: 1573\n` },
    ],
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: '2.0.1',
      GITHUB_OUTPUT: ctx.outputs,
      PUSH_RETRY_SECONDS: '0',
    })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    outputs: readFileSync(ctx.outputs, 'utf8'),
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)),
  }).toStrictEqual({
    exitCode: 0,
    stdout: [
      'a8c8440ea40b: Preparing',
      '::warning::try 1 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 1 of 3 with no new layer pushed: unknown blob',
      'a8c8440ea40b: Pushed',
      '::warning::try 2 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 1 of 3 with no new layer pushed: unknown blob',
      '618263730d05: Pushed',
      '::warning::try 3 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 1 of 3 with no new layer pushed: unknown blob',
      'e7ecced4293b: Pushed',
      '::warning::try 4 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 1 of 3 with no new layer pushed: unknown blob',
      `2.0.1: digest: ${digest} size: 1573`,
      '',
    ].join('\n'),
    stderr: 'unknown blob\n'.repeat(4),
    outputs: `digest=${digest}\n`,
    calls: 'docker push ghcr.io/zgeoff/imp-base:2.0.1\n'.repeat(5),
  });
});

test('it sets no limit on the tries that each push a new layer', async () => {
  const ctx = setupTest();
  const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;
  const layers = Array.from({ length: 12 }, (_, index) => index.toString(16).padStart(12, '0'));

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [
      ...layers.map((layer) => ({
        args: ['push'],
        exitCode: 1,
        stdout: `${layer}: Pushed\n`,
        stderr: 'unknown blob\n',
      })),
      { args: ['push'], stdout: `2.0.1: digest: ${digest} size: 1573\n` },
    ],
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: '2.0.1',
      GITHUB_OUTPUT: ctx.outputs,
      PUSH_RETRY_SECONDS: '0',
    })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    outputs: readFileSync(ctx.outputs, 'utf8'),
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)),
  }).toStrictEqual({
    exitCode: 0,
    stdout: [
      ...layers.flatMap((layer, index) => [
        `${layer}: Pushed`,
        `::warning::try ${String(index + 1)} to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 0 of 3 with no new layer pushed: unknown blob`,
      ]),
      `2.0.1: digest: ${digest} size: 1573`,
      '',
    ].join('\n'),
    stderr: 'unknown blob\n'.repeat(12),
    outputs: `digest=${digest}\n`,
    calls: 'docker push ghcr.io/zgeoff/imp-base:2.0.1\n'.repeat(13),
  });
});

test('it counts a try that pushed again only a layer an earlier try pushed as one with no layer pushed', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [
      {
        args: ['push'],
        exitCode: 1,
        stdout: '618263730d05: Pushed\na8c8440ea40b: Pushed\n',
        stderr: 'unknown blob\n',
      },
      { args: ['push'], exitCode: 1, stdout: 'a8c8440ea40b: Pushed\n', stderr: 'unknown blob\n' },
      { args: ['push'], exitCode: 1, stdout: 'a8c8440ea40b: Pushed\n', stderr: 'unknown blob\n' },
      { args: ['push'], exitCode: 1, stdout: 'a8c8440ea40b: Pushed\n', stderr: 'unknown blob\n' },
    ],
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: '2.0.1',
      GITHUB_OUTPUT: ctx.outputs,
      PUSH_RETRY_SECONDS: '0',
    })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    outputs: readFileSync(ctx.outputs, 'utf8'),
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)),
  }).toStrictEqual({
    exitCode: 1,
    stdout: [
      '618263730d05: Pushed',
      'a8c8440ea40b: Pushed',
      '::warning::try 1 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 0 of 3 with no new layer pushed: unknown blob',
      'a8c8440ea40b: Pushed',
      '::warning::try 2 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 1 of 3 with no new layer pushed: unknown blob',
      'a8c8440ea40b: Pushed',
      '::warning::try 3 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 2 of 3 with no new layer pushed: unknown blob',
      'a8c8440ea40b: Pushed',
      '::warning::try 4 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 3 of 3 with no new layer pushed: unknown blob',
      '::error::the push of ghcr.io/zgeoff/imp-base:2.0.1 failed: unknown blob',
      '',
    ].join('\n'),
    stderr: 'unknown blob\n'.repeat(4),
    outputs: '',
    calls: 'docker push ghcr.io/zgeoff/imp-base:2.0.1\n'.repeat(4),
  });
});

test('it counts a layer that any earlier try pushed as no layer pushed, when tries alternate layers', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [
      { args: ['push'], exitCode: 1, stdout: '618263730d05: Pushed\n', stderr: 'unknown blob\n' },
      { args: ['push'], exitCode: 1, stdout: 'a8c8440ea40b: Pushed\n', stderr: 'unknown blob\n' },
      { args: ['push'], exitCode: 1, stdout: '618263730d05: Pushed\n', stderr: 'unknown blob\n' },
      { args: ['push'], exitCode: 1, stdout: 'a8c8440ea40b: Pushed\n', stderr: 'unknown blob\n' },
      { args: ['push'], exitCode: 1, stdout: '618263730d05: Pushed\n', stderr: 'unknown blob\n' },
    ],
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: '2.0.1',
      GITHUB_OUTPUT: ctx.outputs,
      PUSH_RETRY_SECONDS: '0',
    })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    outputs: readFileSync(ctx.outputs, 'utf8'),
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)),
  }).toStrictEqual({
    exitCode: 1,
    stdout: [
      '618263730d05: Pushed',
      '::warning::try 1 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 0 of 3 with no new layer pushed: unknown blob',
      'a8c8440ea40b: Pushed',
      '::warning::try 2 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 0 of 3 with no new layer pushed: unknown blob',
      '618263730d05: Pushed',
      '::warning::try 3 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 1 of 3 with no new layer pushed: unknown blob',
      'a8c8440ea40b: Pushed',
      '::warning::try 4 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 2 of 3 with no new layer pushed: unknown blob',
      '618263730d05: Pushed',
      '::warning::try 5 to push ghcr.io/zgeoff/imp-base:2.0.1 failed, 3 of 3 with no new layer pushed: unknown blob',
      '::error::the push of ghcr.io/zgeoff/imp-base:2.0.1 failed: unknown blob',
      '',
    ].join('\n'),
    stderr: 'unknown blob\n'.repeat(5),
    outputs: '',
    calls: 'docker push ghcr.io/zgeoff/imp-base:2.0.1\n'.repeat(5),
  });
});

test('it fails at once when the registry refuses the push', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [{ args: ['push'], exitCode: 1, stderr: 'denied: denied\n' }],
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMAGE: 'ghcr.io/zgeoff/imp-base',
      BUILT_TAG: '2.0.1',
      PUSH_TAG: '2.0.1',
      GITHUB_OUTPUT: ctx.outputs,
      PUSH_RETRY_SECONDS: '0',
    })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 1,
    stdout: expect.stringContaining(
      '::error::the push of ghcr.io/zgeoff/imp-base:2.0.1 failed: denied: denied\n',
    ),
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    'docker push ghcr.io/zgeoff/imp-base:2.0.1\n',
  );
});

test('it writes the digest to DIGEST_FILE when the step sets one', async () => {
  const ctx = setupTest();
  const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;
  const digestFile = join(ctx.directoryPath, 'x86_64');

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ pushed: `2.0.1: digest: ${digest} size: 1573` }),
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

import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { updateEnv } from '@zgeoff/testing';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { pullDockerImage } from './pull-docker-image';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'pull-docker-image-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  updateEnv('PATH', `${directory}:${process.env['PATH'] ?? ''}`);

  const sleeps: number[] = [];

  const sleep = (durationMs: number): Promise<void> => {
    sleeps.push(durationMs);

    return Promise.resolve();
  };

  return { directoryPath: directory, sleeps, sleep };
}

test.each([
  'Error response from daemon: manifest unknown',
  'toomanyrequests: rate limit exceeded',
  'received unexpected HTTP status: 503 Service Unavailable',
  'net/http: TLS handshake timeout',
])('it pulls again after the registry answers %p, and passes once it answers', async (message) => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${[
      `pulls=$(cat ${ctx.directoryPath}/count 2>/dev/null || echo 0)`,
      `echo $((pulls + 1)) > ${ctx.directoryPath}/count`,
      `if [ "$pulls" -lt 2 ]; then echo '${message}' >&2; exit 1; fi`,
    ].join('\n')}`,
  });

  await pullDockerImage('ghcr.io/a/b:1@sha256:12ce', { sleep: ctx.sleep, delayMs: 10 });

  expect({
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n'),
    sleeps: ctx.sleeps,
  }).toStrictEqual({
    calls: [
      'docker pull --quiet ghcr.io/a/b:1@sha256:12ce',
      'docker pull --quiet ghcr.io/a/b:1@sha256:12ce',
      'docker pull --quiet ghcr.io/a/b:1@sha256:12ce',
      '',
    ],
    sleeps: [10, 20],
  });
});

test.each([
  'Error response from daemon: pull access denied',
  'invalid reference format',
  'failed to resolve reference "ghcr.io/a/b:500": pull access denied',
])('it fails at once when the registry answers %p', async (message) => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\necho '${message}' >&2\nexit 1`,
  });

  await expect(
    pullDockerImage('ghcr.io/a/b:1@sha256:12ce', { sleep: ctx.sleep }),
  ).rejects.toMatchObject({
    message: `docker pull --quiet ghcr.io/a/b:1@sha256:12ce exited 1: ${message}`,
  });

  expect(ctx.sleeps).toStrictEqual([]);
});

test('it stops after its attempts when the registry keeps failing', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\necho 'Error response from daemon: manifest unknown' >&2\nexit 1`,
  });

  await expect(
    pullDockerImage('ghcr.io/a/b:1@sha256:12ce', { sleep: ctx.sleep, attempts: 3, delayMs: 1 }),
  ).rejects.toMatchObject({
    message:
      'docker pull ghcr.io/a/b:1@sha256:12ce still failed after 3 attempts: Error response from daemon: manifest unknown',
  });

  expect(ctx.sleeps).toStrictEqual([1, 2]);
});

test('it reads no status code in the image name, and fails at once on a denied pull of tag 500', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\necho 'pull access denied' >&2\nexit 1`,
  });

  await expect(pullDockerImage('ghcr.io/a/b:500', { sleep: ctx.sleep })).rejects.toMatchObject({
    message: 'docker pull --quiet ghcr.io/a/b:500 exited 1: pull access denied',
  });

  expect(ctx.sleeps).toStrictEqual([]);
});

import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildAdvancingClock } from './build-advancing-clock';
import { formatStubCalls } from './format-stub-calls';
import { pullDockerImage } from './pull-docker-image';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'pull-docker-image-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  updateEnv('PATH', `${directory}:${process.env['PATH'] ?? ''}`);

  const clock = createFakeClock();

  return { directoryPath: directory, clock, advancingClock: buildAdvancingClock(clock) };
}

test('it pulls again after manifest unknown, and passes once the registry answers', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${[
      `pulls=$(cat ${ctx.directoryPath}/count 2>/dev/null || echo 0)`,
      `echo $((pulls + 1)) > ${ctx.directoryPath}/count`,
      `if [ "$pulls" -lt 2 ]; then echo 'manifest unknown' >&2; exit 1; fi`,
    ].join('\n')}`,
  });

  await pullDockerImage('ghcr.io/a/b:1@sha256:12ce', { clock: ctx.advancingClock });

  expect({
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n'),
    delays: ctx.clock.delays,
  }).toStrictEqual({
    calls: [
      'docker pull --quiet ghcr.io/a/b:1@sha256:12ce',
      'docker pull --quiet ghcr.io/a/b:1@sha256:12ce',
      'docker pull --quiet ghcr.io/a/b:1@sha256:12ce',
      '',
    ],
    delays: [5000, 10_000],
  });
});

test('it stops after four pulls, 5, 10 and 20 s apart, with the registry message', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\necho 'manifest unknown' >&2\nexit 1`,
  });

  await expect(
    pullDockerImage('ghcr.io/a/b:1@sha256:12ce', { clock: ctx.advancingClock }),
  ).rejects.toThrowWithMessage(
    Error,
    'docker pull ghcr.io/a/b:1@sha256:12ce: still failed after 4 attempts: manifest unknown',
  );

  expect({
    pulls: readStubCalls(ctx.directoryPath).length,
    delays: ctx.clock.delays,
  }).toStrictEqual({ pulls: 4, delays: [5000, 10_000, 20_000] });
});

test('it reads only docker output, so an image tagged toomanyrequests fails at once when denied', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\necho 'pull access denied' >&2\nexit 1`,
  });

  await expect(
    pullDockerImage('ghcr.io/a/b:toomanyrequests', { clock: ctx.advancingClock }),
  ).rejects.toThrowWithMessage(
    Error,
    'docker pull ghcr.io/a/b:toomanyrequests: pull access denied',
  );

  expect(ctx.clock.delays).toStrictEqual([]);
});

test('it pulls nothing more once its signal aborts', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker');

  await expect(
    pullDockerImage('ghcr.io/a/b:1', { clock: ctx.advancingClock, signal: AbortSignal.abort() }),
  ).rejects.toThrow();

  expect(readStubCalls(ctx.directoryPath)).toStrictEqual([]);
});

test('it fails when its signal aborts while a pull runs, even though that pull passes', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  // The pull marks that it started, then waits for the test to let it finish, and passes.
  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\ntouch ${ctx.directoryPath}/started\nwhile [ ! -e ${ctx.directoryPath}/go ]; do sleep 0.01; done`,
  });

  const pulled = pullDockerImage('ghcr.io/a/b:1', {
    clock: ctx.advancingClock,
    signal: controller.signal,
  });

  await waitFor(() => {
    expect(existsSync(join(ctx.directoryPath, 'started'))).toBe(true);
  });

  controller.abort();

  writeFileSync(join(ctx.directoryPath, 'go'), '');

  await expect(pulled).rejects.toThrow();
});

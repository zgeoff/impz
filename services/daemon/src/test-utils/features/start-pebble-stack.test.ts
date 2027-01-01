import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAdvancingClock } from '@impz/shared/test-utils/build-advancing-clock';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { createFakeClock } from '@zgeoff/testing/clock';
import { startPebbleStack } from './start-pebble-stack';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'pebble-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const clock = createFakeClock();

  return { stack, directoryPath: directory, clock, advancingClock: buildAdvancingClock(clock) };
}

test('it refuses a Pebble container name that is taken, before it makes anything', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${['case "$*" in', '  *-pebble) exit 0 ;;', 'esac', 'exit 1'].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  await expect(
    startPebbleStack(ctx.stack, 'imp-acme-it-x', {
      minicaDir: join(ctx.directoryPath, 'ca'),
      clock: ctx.advancingClock,
    }),
  ).rejects.toMatchObject({
    message: 'a container named imp-acme-it-x-pebble is already there',
  });

  await ctx.stack.disposeAsync();

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(calls.split('\n')).toStrictEqual([
    'docker container inspect imp-acme-it-x-pebble',
    'docker container inspect imp-acme-it-x-challtestsrv',
    'docker network inspect imp-acme-it-x-acme',
    '',
  ]);
});

test('it refuses a challtestsrv container name that is taken, before it makes anything', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${['case "$*" in', '  *-challtestsrv) exit 0 ;;', 'esac', 'exit 1'].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  await expect(
    startPebbleStack(ctx.stack, 'imp-acme-it-x', {
      minicaDir: join(ctx.directoryPath, 'ca'),
      clock: ctx.advancingClock,
    }),
  ).rejects.toMatchObject({
    message: 'a container named imp-acme-it-x-challtestsrv is already there',
  });

  await ctx.stack.disposeAsync();

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(calls.split('\n')).toStrictEqual([
    'docker container inspect imp-acme-it-x-pebble',
    'docker container inspect imp-acme-it-x-challtestsrv',
    'docker network inspect imp-acme-it-x-acme',
    '',
  ]);
});

test('it refuses a network name that is taken, before it makes anything', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${['case "$*" in', '  "network inspect "*) exit 0 ;;', 'esac', 'exit 1'].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  await expect(
    startPebbleStack(ctx.stack, 'imp-acme-it-x', {
      minicaDir: join(ctx.directoryPath, 'ca'),
      clock: ctx.advancingClock,
    }),
  ).rejects.toMatchObject({ message: 'a network named imp-acme-it-x-acme is already there' });

  await ctx.stack.disposeAsync();

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(calls.split('\n')).toStrictEqual([
    'docker container inspect imp-acme-it-x-pebble',
    'docker container inspect imp-acme-it-x-challtestsrv',
    'docker network inspect imp-acme-it-x-acme',
    '',
  ]);
});

test('it joins a network that is there when told to reuse it, and leaves that network in place', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${[
      'case "$*" in',
      '  "network inspect "*) exit 0 ;;',
      '  *inspect*) exit 1 ;;',
      '  "start imp-acme-it-x-pebble") exit 1 ;;',
      'esac',
    ].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  await expect(
    startPebbleStack(ctx.stack, 'imp-acme-it-x', {
      minicaDir: join(ctx.directoryPath, 'ca'),
      clock: ctx.advancingClock,
      reuseNetwork: true,
    }),
  ).rejects.toMatchObject({ message: 'docker start imp-acme-it-x-pebble exited 1: ' });

  await ctx.stack.disposeAsync();

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(calls.split('\n').filter((line) => line.startsWith('docker network '))).toStrictEqual([
    'docker network inspect imp-acme-it-x-acme',
  ]);
});

test('it removes only what it made when the Pebble container is not created', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${[
      'case "$*" in',
      '  *inspect*) exit 1 ;;',
      '  *"--name imp-acme-it-x-pebble "*) exit 1 ;;',
      'esac',
    ].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  await expect(
    startPebbleStack(ctx.stack, 'imp-acme-it-x', {
      minicaDir: join(ctx.directoryPath, 'ca'),
      clock: ctx.advancingClock,
    }),
  ).rejects.toBeInstanceOf(Error);

  await ctx.stack.disposeAsync();

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(calls.split('\n').filter((line) => line.includes(' rm '))).toStrictEqual([
    'docker rm --force imp-acme-it-x-challtestsrv',
    'docker network rm imp-acme-it-x-acme',
  ]);
});

test('it removes the Pebble container it created when that container does not start', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${[
      'case "$*" in',
      '  *inspect*) exit 1 ;;',
      '  "start imp-acme-it-x-pebble") exit 1 ;;',
      'esac',
    ].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  await expect(
    startPebbleStack(ctx.stack, 'imp-acme-it-x', {
      minicaDir: join(ctx.directoryPath, 'ca'),
      clock: ctx.advancingClock,
    }),
  ).rejects.toMatchObject({ message: 'docker start imp-acme-it-x-pebble exited 1: ' });

  await ctx.stack.disposeAsync();

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(calls.split('\n').filter((line) => line.includes(' rm '))).toStrictEqual([
    'docker rm --force imp-acme-it-x-pebble',
    'docker rm --force imp-acme-it-x-challtestsrv',
    'docker network rm imp-acme-it-x-acme',
  ]);
});

test('it copies the minica PEM into the directory the caller names', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${['case "$*" in', '  *inspect*|"cp "*) exit 1 ;;', 'esac'].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  await expect(
    startPebbleStack(ctx.stack, 'imp-acme-it-x', {
      minicaDir: join(ctx.directoryPath, 'ca'),
      clock: ctx.advancingClock,
    }),
  ).rejects.toBeInstanceOf(Error);

  await ctx.stack.disposeAsync();

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(calls.split('\n')).toContain(
    `docker cp imp-acme-it-x-pebble:/test/certs/pebble.minica.pem ${join(ctx.directoryPath, 'ca', 'imp-acme-it-x-pebble-minica.pem')}`,
  );
});

test('it pulls both images before it makes anything, and makes nothing when a pull is refused', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${[
      'case "$*" in',
      '  *inspect*) exit 1 ;;',
      '  "pull --quiet ghcr.io/letsencrypt/pebble:"*) echo "pull access denied" >&2; exit 1 ;;',
      'esac',
    ].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  await expect(
    startPebbleStack(ctx.stack, 'imp-acme-it-x', {
      minicaDir: join(ctx.directoryPath, 'ca'),
      clock: ctx.advancingClock,
    }),
  ).rejects.toThrow(/^docker pull ghcr\.io\/letsencrypt\/pebble:\S+: pull access denied$/v);

  await ctx.stack.disposeAsync();

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(calls.split('\n')).toStrictEqual([
    'docker container inspect imp-acme-it-x-pebble',
    'docker container inspect imp-acme-it-x-challtestsrv',
    'docker network inspect imp-acme-it-x-acme',
    expect.stringMatching(/^docker image inspect ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
    expect.stringMatching(/^docker image inspect ghcr\.io\/letsencrypt\/pebble:/v),
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble:/v),
    '',
  ]);
});

test('it pulls no image that docker already holds, and inspects both before it creates', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${[
      'case "$*" in',
      '  "image inspect "*) exit 0 ;;',
      '  *inspect*) exit 1 ;;',
      '  "start imp-acme-it-x-pebble") exit 1 ;;',
      'esac',
    ].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  await expect(
    startPebbleStack(ctx.stack, 'imp-acme-it-x', {
      minicaDir: join(ctx.directoryPath, 'ca'),
      clock: ctx.advancingClock,
    }),
  ).rejects.toMatchObject({ message: 'docker start imp-acme-it-x-pebble exited 1: ' });

  await ctx.stack.disposeAsync();

  const calls = formatStubCalls(readStubCalls(ctx.directoryPath));

  expect(calls.split('\n')).toStrictEqual([
    'docker container inspect imp-acme-it-x-pebble',
    'docker container inspect imp-acme-it-x-challtestsrv',
    'docker network inspect imp-acme-it-x-acme',
    expect.stringMatching(/^docker image inspect ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
    expect.stringMatching(/^docker image inspect ghcr\.io\/letsencrypt\/pebble:/v),
    'docker network create imp-acme-it-x-acme',
    expect.stringMatching(/^docker create --rm --name imp-acme-it-x-challtestsrv /v),
    'docker start imp-acme-it-x-challtestsrv',
    expect.stringMatching(/^docker create --rm --name imp-acme-it-x-pebble /v),
    'docker start imp-acme-it-x-pebble',
    'docker rm --force imp-acme-it-x-pebble',
    'docker rm --force imp-acme-it-x-challtestsrv',
    'docker network rm imp-acme-it-x-acme',
    '',
  ]);
});

test('it pulls a missing image again after manifest unknown, before it makes anything', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${[
      'case "$*" in',
      '  *inspect*) exit 1 ;;',
      '  "pull --quiet ghcr.io/letsencrypt/pebble-challtestsrv:"*)',
      `    if [ ! -e ${ctx.directoryPath}/pulled ]; then`,
      `      touch ${ctx.directoryPath}/pulled; echo 'manifest unknown' >&2; exit 1`,
      '    fi ;;',
      '  "network create "*) exit 1 ;;',
      'esac',
    ].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  await expect(
    startPebbleStack(ctx.stack, 'imp-acme-it-x', {
      minicaDir: join(ctx.directoryPath, 'ca'),
      clock: ctx.advancingClock,
    }),
  ).rejects.toMatchObject({ message: 'docker network create imp-acme-it-x-acme exited 1: ' });

  await ctx.stack.disposeAsync();

  expect({
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n'),
    delays: ctx.clock.delays,
  }).toStrictEqual({
    calls: [
      'docker container inspect imp-acme-it-x-pebble',
      'docker container inspect imp-acme-it-x-challtestsrv',
      'docker network inspect imp-acme-it-x-acme',
      expect.stringMatching(/^docker image inspect ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
      expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
      expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
      expect.stringMatching(/^docker image inspect ghcr\.io\/letsencrypt\/pebble:/v),
      expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble:/v),
      'docker network create imp-acme-it-x-acme',
      '',
    ],
    delays: [5000],
  });
});

test('it makes nothing when its signal aborts while the last pull runs, though that pull passes', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  createStubBin(ctx.directoryPath, 'docker', {
    script: `#!/bin/bash\n${[
      'case "$*" in',
      '  *inspect*) exit 1 ;;',
      '  "pull --quiet ghcr.io/letsencrypt/pebble:"*)',
      `    touch ${ctx.directoryPath}/started`,
      `    while [ ! -e ${ctx.directoryPath}/go ]; do sleep 0.01; done ;;`,
      'esac',
    ].join('\n')}`,
  });

  updateEnv('PATH', `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`);

  const started = startPebbleStack(ctx.stack, 'imp-acme-it-x', {
    minicaDir: join(ctx.directoryPath, 'ca'),
    clock: ctx.advancingClock,
    signal: controller.signal,
  });

  await waitFor(() => {
    expect(existsSync(join(ctx.directoryPath, 'started'))).toBe(true);
  });

  controller.abort();

  writeFileSync(join(ctx.directoryPath, 'go'), '');

  await expect(started).rejects.toThrow();

  await ctx.stack.disposeAsync();

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    'docker container inspect imp-acme-it-x-pebble',
    'docker container inspect imp-acme-it-x-challtestsrv',
    'docker network inspect imp-acme-it-x-acme',
    expect.stringMatching(/^docker image inspect ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
    expect.stringMatching(/^docker image inspect ghcr\.io\/letsencrypt\/pebble:/v),
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble:/v),
    '',
  ]);
});

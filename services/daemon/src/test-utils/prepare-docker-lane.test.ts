import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAdvancingClock } from '@impz/shared/test-utils/build-advancing-clock';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { createFakeClock } from '@zgeoff/testing/clock';
import prepareDockerLane from './prepare-docker-lane';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-prepare-docker-lane-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const clock = createFakeClock();

  return {
    directoryPath: directory,
    clock,
    prepareLane: (lane: string) =>
      prepareDockerLane(
        {
          repoRoot: directory,
          lane: {
            name: lane,
            suffix: `.${lane}`,
            limitMs: 5000,
            parallel: 1,
            memory: null,
            testMemoryBytes: 100 * 1024 * 1024,
            start: 'services/daemon/src/test-utils/prepare-docker-lane.ts',
            stop: null,
          },
          runID: '4242',
          environment: { ...process.env, PATH: `${directory}:${process.env['PATH'] ?? ''}` },
        },
        buildAdvancingClock(clock),
      ),
  };
}

test('it pulls each image of the lane, then starts one container of each on a network it removes', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker');

  await ctx.prepareLane('headscale');

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    expect.stringMatching(/^docker pull --quiet mirror\.gcr\.io\/headscale\/headscale:/v),
    expect.stringMatching(/^docker pull --quiet mirror\.gcr\.io\/tailscale\/tailscale:/v),
    'docker network create imp-headscale-lane-warm-up-4242',
    expect.stringMatching(
      /^docker create --name imp-headscale-lane-warm-up-4242-headscale --network imp-headscale-lane-warm-up-4242 -p 127\.0\.0\.1::80 mirror\.gcr\.io\/headscale\/headscale:/v,
    ),
    'docker start imp-headscale-lane-warm-up-4242-headscale',
    expect.stringMatching(
      /^docker create --name imp-headscale-lane-warm-up-4242-tailscale --network imp-headscale-lane-warm-up-4242 -p 127\.0\.0\.1::80 mirror\.gcr\.io\/tailscale\/tailscale:/v,
    ),
    'docker start imp-headscale-lane-warm-up-4242-tailscale',
    'docker rm --force imp-headscale-lane-warm-up-4242-headscale imp-headscale-lane-warm-up-4242-tailscale',
    'docker network rm imp-headscale-lane-warm-up-4242',
    '',
  ]);
});

test('it fails, and makes nothing, when a pull fails', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [{ args: ['pull'], exitCode: 1, stderr: 'pull access denied' }, { args: [] }],
  });

  await expect(ctx.prepareLane('pebble')).rejects.toThrow(
    /^docker pull ghcr\.io\/letsencrypt\/pebble:\S+: pull access denied$/v,
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble:/v),
    '',
  ]);
});

test('it pulls an image again after a rate limit, then pulls the next and starts the warm-up', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [
      { args: ['pull'], exitCode: 1, stderr: 'toomanyrequests: rate limit' },
      { args: ['network', 'create'], exitCode: 1, stderr: 'pool overlaps' },
      { args: [] },
    ],
  });

  await expect(ctx.prepareLane('pebble')).rejects.toThrow(
    'docker network create imp-pebble-lane-warm-up-4242 exited 1',
  );

  expect({
    calls: formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n'),
    delays: ctx.clock.delays,
  }).toStrictEqual({
    calls: [
      expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble:/v),
      expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble:/v),
      expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
      'docker network create imp-pebble-lane-warm-up-4242',
      '',
    ],
    delays: [5000],
  });
});

test('it fails, and creates no container, when the network will not create', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [{ args: ['network', 'create'], exitCode: 1, stderr: 'pool overlaps' }, { args: [] }],
  });

  await expect(ctx.prepareLane('pebble')).rejects.toThrow(
    'docker network create imp-pebble-lane-warm-up-4242 exited 1',
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble:/v),
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
    'docker network create imp-pebble-lane-warm-up-4242',
    '',
  ]);
});

test('it removes its containers and network, and fails, when a container will not create', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [{ args: ['create'], exitCode: 1, stderr: 'no such image' }, { args: [] }],
  });

  await expect(ctx.prepareLane('pebble')).rejects.toThrow(
    /^docker create --name imp-pebble-lane-warm-up-4242-pebble .+ exited 1$/v,
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble:/v),
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
    'docker network create imp-pebble-lane-warm-up-4242',
    expect.stringMatching(/^docker create --name imp-pebble-lane-warm-up-4242-pebble /v),
    'docker rm --force imp-pebble-lane-warm-up-4242-pebble imp-pebble-lane-warm-up-4242-challtestsrv',
    'docker network rm imp-pebble-lane-warm-up-4242',
    '',
  ]);
});

test('it removes its containers and network when a container will not start', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [{ args: ['start'], exitCode: 1 }, { args: [] }],
  });

  await expect(ctx.prepareLane('pebble')).rejects.toThrow(
    'docker start imp-pebble-lane-warm-up-4242-pebble exited 1',
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble:/v),
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
    'docker network create imp-pebble-lane-warm-up-4242',
    expect.stringMatching(/^docker create --name imp-pebble-lane-warm-up-4242-pebble /v),
    'docker start imp-pebble-lane-warm-up-4242-pebble',
    'docker rm --force imp-pebble-lane-warm-up-4242-pebble imp-pebble-lane-warm-up-4242-challtestsrv',
    'docker network rm imp-pebble-lane-warm-up-4242',
    '',
  ]);
});

test('it still removes its network, and fails, when removing its containers fails', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [
      { args: ['rm'], exitCode: 1, stderr: 'cannot remove a container: device busy' },
      { args: [] },
    ],
  });

  await expect(ctx.prepareLane('pebble')).rejects.toThrow(
    'docker rm --force imp-pebble-lane-warm-up-4242-pebble imp-pebble-lane-warm-up-4242-challtestsrv exited 1',
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble:/v),
    expect.stringMatching(/^docker pull --quiet ghcr\.io\/letsencrypt\/pebble-challtestsrv:/v),
    'docker network create imp-pebble-lane-warm-up-4242',
    expect.stringMatching(/^docker create --name imp-pebble-lane-warm-up-4242-pebble /v),
    'docker start imp-pebble-lane-warm-up-4242-pebble',
    expect.stringMatching(/^docker create --name imp-pebble-lane-warm-up-4242-challtestsrv /v),
    'docker start imp-pebble-lane-warm-up-4242-challtestsrv',
    'docker rm --force imp-pebble-lane-warm-up-4242-pebble imp-pebble-lane-warm-up-4242-challtestsrv',
    'docker network rm imp-pebble-lane-warm-up-4242',
    '',
  ]);
});

test('it fails when removing its network fails, after it removed its containers', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    answers: [{ args: ['network', 'rm'], exitCode: 1 }, { args: [] }],
  });

  await expect(ctx.prepareLane('pebble')).rejects.toThrow(
    'docker network rm imp-pebble-lane-warm-up-4242 exited 1',
  );
});

test('it refuses a lane it has no images for, and runs no docker', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker');

  await expect(ctx.prepareLane('browser')).rejects.toThrow();

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual(['']);
});

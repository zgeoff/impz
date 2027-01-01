import { expect, test } from 'bun:test';
import { buildStubImageBuilder } from '@impz/testing/stand-in/images/build-stub-image-builder';
import { toSettledResult } from '@zgeoff/std';
import { buildImpdLog } from '../../../impd/build-impd-log';
import { loadGuestImage } from './load-guest-image';
import { PIN_INSPECT_FORMAT } from './pick-repo-digest';

test('it pulls the ref for the platform, tags it and gives its registry digest', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const digest = await loadGuestImage(builder.exec, {
    ref: 'busybox:1.37',
    platform: 'linux/amd64',
    signal: new AbortController().signal,
    log: buildImpdLog('image'),
  });

  expect({
    digest,
    runs: builder.guest.runs.map((run) => run.argv.join(' ')),
  }).toStrictEqual({
    digest: `busybox@sha256:${'b'.repeat(64)}`,
    runs: [
      'docker pull --quiet --platform linux/amd64 busybox:1.37',
      `docker image inspect --format ${PIN_INSPECT_FORMAT} busybox:1.37`,
      'docker tag busybox:1.37 imp-build:latest',
    ],
  });
});

test('it refuses a ref whose pull in the builder fails as BAD_REQUEST', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({ code: 1, stderr: 'manifest unknown\n' }),
  });

  await expect(
    loadGuestImage(builder.exec, {
      ref: 'busybox:9',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
      log: buildImpdLog('image'),
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'the pull of busybox:9 in the builder failed: manifest unknown',
  });
});

test('it keeps the last 4000 characters of a long pull failure', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({ code: 1, stderr: `${'x'.repeat(5000)}denied\n` }),
  });

  await expect(
    loadGuestImage(builder.exec, {
      ref: 'busybox:9',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
      log: buildImpdLog('image'),
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: `the pull of busybox:9 in the builder failed: ${'x'.repeat(3994)}denied`,
  });
});

test("it refuses a ref the registry denies to the builder's engine", async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({
      code: 1,
      stderr:
        'Error response from daemon: pull access denied for private/x, repository does not exist or may require docker login\n',
    }),
  });

  await expect(
    loadGuestImage(builder.exec, {
      ref: 'private/x:1',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
      log: buildImpdLog('image'),
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      'the pull of private/x:1 in the builder failed: Error response from daemon: pull access denied for private/x, repository does not exist or may require docker login',
  });
});

test("it refuses a ref whose registry the builder's engine cannot reach", async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({
      code: 1,
      stderr:
        'Error response from daemon: Get "https://localhost:5320/v2/": dial tcp 127.0.0.1:5320: connect: connection refused\n',
    }),
  });

  await expect(
    loadGuestImage(builder.exec, {
      ref: 'localhost:5320/x:1',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
      log: buildImpdLog('image'),
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      'the pull of localhost:5320/x:1 in the builder failed: Error response from daemon: Get "https://localhost:5320/v2/": dial tcp 127.0.0.1:5320: connect: connection refused',
  });
});

test('it fails when the inspect after the pull exits non-zero', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { pin: 'No such image: busybox:1.37' },
  });

  await expect(
    loadGuestImage(builder.exec, {
      ref: 'busybox:1.37',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
      log: buildImpdLog('image'),
    }),
  ).rejects.toThrowWithMessage(
    Error,
    'docker image inspect busybox:1.37 failed after its pull in the builder',
  );
});

test('it refuses an image the builder pulled for another platform', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    architecture: 'aarch64',
  });

  await expect(
    loadGuestImage(builder.exec, {
      ref: 'busybox:1.37',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
      log: buildImpdLog('image'),
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'busybox:1.37 is for linux/arm64, and the builder builds for linux/amd64',
  });
});

test('it fails when the tag in the builder exits non-zero', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { tag: 'no space left on device' },
  });

  await expect(
    loadGuestImage(builder.exec, {
      ref: 'busybox:1.37',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
      log: buildImpdLog('image'),
    }),
  ).rejects.toThrowWithMessage(Error, 'docker tag in the builder: no space left on device');
});

test('it pulls again when the pull in the builder fails to copy a blob, and gives the digest', async () => {
  const answers = [
    {
      code: 1,
      stderr: `failed to copy: httpReadSeeker: failed open: could not fetch content descriptor sha256:${'c'.repeat(64)} (application/vnd.in-toto+json) from remote: not found\n`,
    },
    {},
  ];

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => answers.shift() ?? {},
  });

  const digest = await loadGuestImage(builder.exec, {
    ref: 'busybox:1.37',
    platform: 'linux/amd64',
    signal: new AbortController().signal,
    log: buildImpdLog('image'),
  });

  expect({
    digest,
    pulls: builder.guest.runs.filter((run) => run.argv[1] === 'pull').length,
  }).toStrictEqual({
    digest: `busybox@sha256:${'b'.repeat(64)}`,
    pulls: 2,
  });
});

test('it refuses as BAD_REQUEST with the third failure a pull that fails to copy a blob three times', async () => {
  const answers = [
    { code: 1, stderr: 'failed to copy: first EOF\n' },
    { code: 1, stderr: 'failed to copy: second EOF\n' },
    { code: 1, stderr: 'failed to copy: third EOF\n' },
  ];

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => answers.shift() ?? {},
  });

  const loaded = await toSettledResult(
    loadGuestImage(builder.exec, {
      ref: 'busybox:1.37',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
      log: buildImpdLog('image'),
    }),
  );

  expect({
    loaded,
    pulls: builder.guest.runs.filter((run) => run.argv[1] === 'pull').length,
  }).toMatchObject({
    loaded: {
      status: 'rejected',
      reason: {
        code: 'BAD_REQUEST',
        message: 'the pull of busybox:1.37 in the builder failed: failed to copy: third EOF',
      },
    },
    pulls: 3,
  });
});

test('it refuses after one pull a pull that the registry denies in words that name a copy', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({
      code: 1,
      stderr: 'Error response from daemon: denied: failed to copy: repository is unavailable\n',
    }),
  });

  const failed = loadGuestImage(builder.exec, {
    ref: 'busybox:1.37',
    platform: 'linux/amd64',
    signal: new AbortController().signal,
    log: buildImpdLog('image'),
  });

  await expect(failed).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  expect(builder.guest.runs.map((run) => run.argv.join(' '))).toStrictEqual([
    'docker pull --quiet --platform linux/amd64 busybox:1.37',
  ]);
});

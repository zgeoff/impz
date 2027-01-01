import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { createBuildEngine } from '../features/image-builds/build-engine';
import { DOCKERFILE_FRONTEND } from '../features/image-builds/dockerfile/dockerfile-frontend';
import type { GuestExec } from '../features/image-builds/types';
import { createStubDockerCli } from '../test-utils/services/create-stub-docker-cli';
import type { StubDockerCliOptions } from '../test-utils/services/create-stub-docker-cli';
import { buildImageRules } from './build-image-rules';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-build-engine-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const logged: unknown[] = [];

  // the engine of a build, over the rules of the images service
  const createEngine = (exec: GuestExec) =>
    createBuildEngine(exec, {
      rules: buildImageRules(),
      log: {
        info: (message, fields) => {
          logged.push([message, fields]);
        },
      },
    });

  return {
    logged,
    createEngine,
    createDockerEngine: (options: Omit<StubDockerCliOptions, 'directory'>) => {
      const stub = createStubDockerCli({ ...options, directory });

      const engine = createEngine((argv, run) =>
        runCommand(argv, { env: { PATH: stub.path }, signal: run.signal }),
      );

      return { ...engine, readCalls: () => stub.readCalls() };
    },
  };
}

test('#readPlatform reads the engine platform as containerd names it', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({ version: { os: 'linux', arch: 'aarch64' } });

  const platform = await engine.readPlatform(new AbortController().signal);

  expect(platform).toBe('linux/arm64');
});

test('#readPlatform fails to read the platform of an engine that does not answer', async () => {
  const ctx = await setupTest();

  const engine = ctx.createEngine(() =>
    Promise.resolve({ exitCode: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon\n' }),
  );

  await expect(engine.readPlatform(new AbortController().signal)).rejects.toThrowWithMessage(
    Error,
    'docker version: Cannot connect to the Docker daemon',
  );
});

test('#readPlatform fails to read a version answer that names no platform', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({ version: { stdout: 'null null' } });

  await expect(engine.readPlatform(new AbortController().signal)).rejects.toThrowWithMessage(
    Error,
    /expected string, received null/v,
  );
});

test('#readPlatform refuses to read the platform once its signal aborted', async () => {
  const ctx = await setupTest();

  const engine = ctx.createEngine(() =>
    Promise.resolve({ exitCode: 0, stdout: '"linux" "amd64"\n', stderr: '' }),
  );

  await expect(engine.readPlatform(AbortSignal.abort())).rejects.toMatchObject({
    name: 'AbortError',
  });
});

test('#loadImage reads an image the engine has without a pull', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({
    images: [
      {
        refs: ['busybox:1.37'],
        inspects: [{ Id: 'sha256:1', RepoDigests: ['busybox@sha256:2'], Config: {} }],
      },
    ],
  });

  const inspect = await engine.loadImage(
    { ref: 'busybox:1.37', use: 'FROM' },
    new AbortController().signal,
  );

  expect(inspect).toStrictEqual({
    Id: 'sha256:1',
    RepoDigests: ['busybox@sha256:2'],
    Os: 'linux',
    Architecture: 'amd64',
    OnBuild: null,
  });

  expect(engine.readCalls().filter((call) => call.startsWith('pull'))).toStrictEqual([]);
});

test('#loadImage pulls an image the engine lacks, then reads it', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({
    images: [
      {
        refs: ['busybox:1.37'],
        inspects: [{ Id: 'sha256:1', RepoDigests: ['busybox@sha256:2'], Config: {} }],
        isOnHost: false,
      },
    ],
  });

  await engine.loadImage({ ref: 'busybox:1.37', use: 'FROM' }, new AbortController().signal);

  expect(engine.readCalls().map((call) => call.split(' ').slice(0, 2).join(' '))).toStrictEqual([
    'image inspect',
    'pull --quiet',
    'image inspect',
  ]);
});

test('#loadImage pulls again when a pull fails to copy a blob, then reads the image', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({
    images: [
      {
        refs: ['busybox:1.37'],
        inspects: [{ Id: 'sha256:1', RepoDigests: ['busybox@sha256:2'], Config: {} }],
        isOnHost: false,
        pull: { stderr: 'failed to copy: httpReadSeeker: failed open: not found', failures: 2 },
      },
    ],
  });

  const loaded = await engine.loadImage(
    { ref: 'busybox:1.37', use: 'FROM' },
    new AbortController().signal,
  );

  expect({
    loaded,
    calls: engine.readCalls().map((call) => call.split(' ').slice(0, 2).join(' ')),
  }).toStrictEqual({
    loaded: {
      Id: 'sha256:1',
      RepoDigests: ['busybox@sha256:2'],
      Os: 'linux',
      Architecture: 'amd64',
      OnBuild: null,
    },
    calls: ['image inspect', 'pull --quiet', 'pull --quiet', 'pull --quiet', 'image inspect'],
  });
});

test('#loadImage refuses an image whose pull fails with BAD_REQUEST', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({
    images: [
      {
        refs: ['mnt.test/x:1'],
        inspects: [{ Id: 'sha256:1' }],
        isOnHost: false,
        pull: { stderr: 'no such registry' },
      },
    ],
  });

  const refused = await engine.loadImage(
    { ref: 'mnt.test/x:1', use: 'COPY --from' },
    new AbortController().signal,
  );

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message: 'COPY --from mnt.test/x:1: the pull failed: no such registry',
  });
});

test('#loadImage keeps the last 4000 characters of a failed pull', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({
    images: [
      {
        refs: ['a:1'],
        inspects: [{ Id: 'sha256:1' }],
        isOnHost: false,
        pull: { stderr: `${'x'.repeat(5000)}denied` },
      },
    ],
  });

  const refused = await engine.loadImage({ ref: 'a:1', use: 'FROM' }, new AbortController().signal);

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message: `FROM a:1: the pull failed: ${'x'.repeat(3994)}denied`,
  });
});

test('#loadImage fails an image the engine still lacks after its pull', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({
    images: [{ refs: ['a:1'], inspects: [{ Id: 'sha256:1' }], isOnHost: false, pull: 'lost' }],
  });

  await expect(
    engine.loadImage({ ref: 'a:1', use: 'FROM' }, new AbortController().signal),
  ).rejects.toThrowWithMessage(Error, 'docker image inspect a:1 failed after its pull');
});

test('#loadFrontend pulls no frontend the engine has', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({
    images: [{ refs: [DOCKERFILE_FRONTEND], inspects: [{ Id: 'sha256:f' }] }],
  });

  const refused = await engine.loadFrontend(new AbortController().signal);

  expect(refused).toBeNull();

  expect(engine.readCalls()).toStrictEqual([
    'image inspect --format {{.Id}} mirror.gcr.io/docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183',
  ]);
});

test('#loadFrontend pulls the frontend the engine lacks', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({
    images: [{ refs: [DOCKERFILE_FRONTEND], inspects: [{ Id: 'sha256:f' }], isOnHost: false }],
  });

  await engine.loadFrontend(new AbortController().signal);

  expect(engine.readCalls()).toStrictEqual([
    'image inspect --format {{.Id}} mirror.gcr.io/docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183',
    'pull --quiet mirror.gcr.io/docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183',
  ]);

  expect(ctx.logged).toStrictEqual([
    ['pulled the Dockerfile frontend {frontend}', { frontend: DOCKERFILE_FRONTEND }],
  ]);
});

test('#loadFrontend refuses with BAD_GATEWAY once three pulls of the frontend fail to copy a blob', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({
    images: [
      {
        refs: [DOCKERFILE_FRONTEND],
        inspects: [{ Id: 'sha256:f' }],
        isOnHost: false,
        pull: { stderr: 'failed to copy: unexpected EOF', failures: 3 },
      },
    ],
  });

  const refused = await engine.loadFrontend(new AbortController().signal);

  expect({
    refused,
    pulls: engine.readCalls().filter((call) => call.startsWith('pull')).length,
  }).toStrictEqual({
    refused: {
      kind: 'refused',
      code: 'BAD_GATEWAY',
      message: `the Dockerfile frontend ${DOCKERFILE_FRONTEND}: the pull failed: failed to copy: unexpected EOF`,
    },
    pulls: 3,
  });
});

test('#loadFrontend refuses with BAD_GATEWAY when the frontend’s pull fails', async () => {
  const ctx = await setupTest();

  const engine = ctx.createDockerEngine({
    images: [
      {
        refs: [DOCKERFILE_FRONTEND],
        inspects: [{ Id: 'sha256:f' }],
        isOnHost: false,
        pull: { stderr: 'no route to host' },
      },
    ],
  });

  const refused = await engine.loadFrontend(new AbortController().signal);

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'BAD_GATEWAY',
    message: `the Dockerfile frontend ${DOCKERFILE_FRONTEND}: the pull failed: no route to host`,
  });
});

test('#formatKey reads two spellings of one image as the same', () => {
  const rules = buildImageRules();

  expect(rules.formatKey('busybox')).toBe(rules.formatKey('docker.io/library/busybox:latest'));
});

test('#checkPlatform refuses an image of another platform with BAD_REQUEST', () => {
  const refused = buildImageRules().checkPlatform(
    'FROM busybox:1',
    { Id: 'sha256:1', RepoDigests: null, Os: 'linux', Architecture: 'arm64', OnBuild: null },
    'linux/amd64',
  );

  expect(refused).toMatchObject({ kind: 'refused', code: 'BAD_REQUEST' });
});

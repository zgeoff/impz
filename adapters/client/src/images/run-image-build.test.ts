import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageBuildProgress } from '@impz/api';
import { buildStubImageBuilder, createFilesTar, startBuilderImpd } from '@impz/daemon/test-utils';
import { buildStubRepeat } from '@impz/daemon/test-utils/platform/build-stub-repeat';
import { network } from '@impz/shared/test-utils/network';
import { ORPCError } from '@orpc/client';
import { waitFor } from '@zgeoff/testing';
import { http } from 'msw';
import invariant from 'tiny-invariant';
import { readErrorStatus } from '../connection/read-error-status';
import { createImpClient } from '../create-imp-client';
import { MissingFeatureError } from '../features/require-features';
import { makeStubImpdWithoutFeature } from '../test-utils/make-stub-impd-without-feature';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = 'root-token';

  const workDir = await mkdtemp(join(tmpdir(), 'imp-client-engine-'));

  stack.defer(() => rm(workDir, { recursive: true, force: true }));

  const startImpd = async (
    builder: Parameters<typeof startBuilderImpd>[1],
    boundaries: Readonly<{
      keepaliveMs?: number;
      keepaliveRepeat?: ReturnType<typeof buildStubRepeat>['repeat'];
    }> = {},
  ) => {
    const harness = await startBuilderImpd(stack, builder, {
      rootToken,
      frozenClockMs: Date.UTC(2026, 0, 1),
      boundaries,
    });

    return { impd: harness.impd, url: `${harness.url}/` };
  };

  return {
    startImpd,
    workDir,
    rootToken,
  };
}

test('it throws PAYLOAD_TOO_LARGE for a context over the limit impd keeps', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const host = await ctx.startImpd(builder);

  const client = createImpClient({ url: host.url, token: ctx.rootToken });

  // fetch keeps the declared size only for a stream the caller made, and it
  // fails a request whose stream ends short of that size, so this one stays open
  const context = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(new TextEncoder().encode('tar'));
    },
  });

  const building = client.createImage('big', context, { size: 1024 ** 3 + 1 });

  await expect(building).rejects.toBeInstanceOf(ORPCError);

  await expect(building).rejects.toMatchObject({
    code: 'PAYLOAD_TOO_LARGE',
    cause: { response: { status: 413 } },
  });
});

test('it throws BAD_REQUEST for a Dockerfile outside the context', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const host = await ctx.startImpd(builder);

  const client = createImpClient({ url: host.url, token: ctx.rootToken });

  await expect(
    client.createImage('web', new Blob(['tar']), { dockerfile: '../Dockerfile' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST', cause: { response: { status: 400 } } });
});

test('it throws UNAUTHORIZED for a wrong token', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const host = await ctx.startImpd(builder);

  const client = createImpClient({ url: host.url, token: 'wrong' });

  await expect(client.createImage('web', new Blob(['tar']))).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    cause: { response: { status: 401 } },
  });
});

test('it uploads a Blob as the build context and answers the image', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.workDir, { hello: 'built\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const host = await ctx.startImpd(builder);

  await mkdir(join(ctx.workDir, 'context'));
  await writeFile(join(ctx.workDir, 'context', 'Dockerfile'), 'FROM scratch\nCOPY note /\n');
  await writeFile(join(ctx.workDir, 'context', 'note'), 'as a blob');

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.workDir, 'context'), '-c', '.']).stdout;
  const client = createImpClient({ url: host.url, token: ctx.rootToken });

  const built = await client.createImage('web', new Blob([tar]));

  const note = Bun.spawnSync(['tar', '-xO', '-f', '-', '--wildcards', '*note'], {
    stdin: builder.builtContexts.at(0) ?? new Uint8Array(),
  });

  expect(built).toStrictEqual({
    id: expect.toBeString(),
    name: 'web',
    ref: 'imp/web:latest',
    digest: expect.stringMatching(/^imp-build-[0-9a-f]{64}$/u),
    source: 'oci',
    createdAt: expect.toBeDate(),
    sizeBytes: expect.toBeNumber(),
    arch: 'x86_64',
    pinned: false,
    aliases: [],
  });

  expect(note.stdout.toString()).toBe('as a blob');
});

test('it answers the image with the aliases that point at it', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.workDir, { hello: 'built\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const host = await ctx.startImpd(builder);

  await mkdir(join(ctx.workDir, 'context'));
  await writeFile(join(ctx.workDir, 'context', 'Dockerfile'), 'FROM scratch\nCOPY note /\n');
  await writeFile(join(ctx.workDir, 'context', 'note'), 'as a blob');

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.workDir, 'context'), '-c', '.']).stdout;
  const client = createImpClient({ url: host.url, token: ctx.rootToken });

  await client.createImage('web', new Blob([tar]));
  await client.images.alias({ alias: 'agent', image: 'web' });

  const rebuilt = await client.createImage('web', new Blob([tar]));

  expect(rebuilt).toStrictEqual({
    id: expect.toBeString(),
    name: 'web',
    ref: 'imp/web:latest',
    digest: expect.stringMatching(/^imp-build-[0-9a-f]{64}$/u),
    source: 'oci',
    createdAt: expect.toBeDate(),
    sizeBytes: expect.toBeNumber(),
    arch: 'x86_64',
    pinned: false,
    aliases: ['agent'],
  });
});

test('it uploads bytes as the build context', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.workDir, { hello: 'built\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const host = await ctx.startImpd(builder);

  await mkdir(join(ctx.workDir, 'context'));
  await writeFile(join(ctx.workDir, 'context', 'Dockerfile'), 'FROM scratch\nCOPY note /\n');
  await writeFile(join(ctx.workDir, 'context', 'note'), 'as bytes');

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.workDir, 'context'), '-c', '.']).stdout;
  const client = createImpClient({ url: host.url, token: ctx.rootToken });

  const built = await client.createImage('web', new Uint8Array(tar));

  const note = Bun.spawnSync(['tar', '-xO', '-f', '-', '--wildcards', '*note'], {
    stdin: builder.builtContexts.at(0) ?? new Uint8Array(),
  });

  expect(built).toStrictEqual({
    id: expect.toBeString(),
    name: 'web',
    ref: 'imp/web:latest',
    digest: expect.stringMatching(/^imp-build-[0-9a-f]{64}$/u),
    source: 'oci',
    createdAt: expect.toBeDate(),
    sizeBytes: expect.toBeNumber(),
    arch: 'x86_64',
    pinned: false,
    aliases: [],
  });

  expect(note.stdout.toString()).toBe('as bytes');
});

test('it uploads a stream as the build context', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.workDir, { hello: 'built\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const host = await ctx.startImpd(builder);

  await mkdir(join(ctx.workDir, 'context'));
  await writeFile(join(ctx.workDir, 'context', 'Dockerfile'), 'FROM scratch\nCOPY note /\n');
  await writeFile(join(ctx.workDir, 'context', 'note'), 'as a stream');

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.workDir, 'context'), '-c', '.']).stdout;
  const client = createImpClient({ url: host.url, token: ctx.rootToken });

  const built = await client.createImage('web', new Blob([tar]).stream());

  const note = Bun.spawnSync(['tar', '-xO', '-f', '-', '--wildcards', '*note'], {
    stdin: builder.builtContexts.at(0) ?? new Uint8Array(),
  });

  expect(built).toStrictEqual({
    id: expect.toBeString(),
    name: 'web',
    ref: 'imp/web:latest',
    digest: expect.stringMatching(/^imp-build-[0-9a-f]{64}$/u),
    source: 'oci',
    createdAt: expect.toBeDate(),
    sizeBytes: expect.toBeNumber(),
    arch: 'x86_64',
    pinned: false,
    aliases: [],
  });

  expect(note.stdout.toString()).toBe('as a stream');
});

test('it uploads the context under the name, the Dockerfile and the token', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.workDir, { hello: 'built\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const host = await ctx.startImpd(builder);

  await mkdir(join(ctx.workDir, 'context', 'sub'), { recursive: true });
  await writeFile(join(ctx.workDir, 'context', 'sub', 'Dockerfile'), 'FROM scratch\n');

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.workDir, 'context'), '-c', '.']).stdout;
  const received = mock<(url: string, headers: Readonly<Record<string, string>>) => void>();

  network.use(
    http.post('http://impd.test/images/build-context', (info) => {
      received(info.request.url, Object.fromEntries(info.request.headers));

      return host.impd.api.app.handle(info.request);
    }),
    http.all('http://impd.test/rpc/*', (info) => host.impd.api.app.handle(info.request)),
  );

  const client = createImpClient({ url: 'http://impd.test/', token: ctx.rootToken });

  await client.createImage('web', new Blob([tar]), { dockerfile: 'sub/Dockerfile' });

  const [call] = received.mock.calls;

  expect(received).toHaveBeenCalledOnce();

  expect(call?.[0]).toBe(
    'http://impd.test/images/build-context?name=web&dockerfile=sub%2FDockerfile',
  );

  expect(call?.[1]).toContainEntries([
    ['authorization', `Bearer ${ctx.rootToken}`],
    ['content-type', 'application/x-tar'],
  ]);
});

test('it sends the size of a stream as its Content-Length, which impd builds to', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.workDir, { hello: 'built\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const host = await ctx.startImpd(builder);

  await mkdir(join(ctx.workDir, 'context'));
  await writeFile(join(ctx.workDir, 'context', 'Dockerfile'), 'FROM scratch\nCOPY note /\n');
  await writeFile(join(ctx.workDir, 'context', 'note'), 'with its size');

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.workDir, 'context'), '-c', '.']).stdout;
  const client = createImpClient({ url: host.url, token: ctx.rootToken });

  // fetch keeps the declared size only for a stream the caller made.
  const context = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(tar.subarray(0, 512));
      controller.enqueue(tar.subarray(512));
      controller.close();
    },
  });

  const built = await client.createImage('web', context, { size: tar.byteLength });

  const note = Bun.spawnSync(['tar', '-xO', '-f', '-', '--wildcards', '*note'], {
    stdin: builder.builtContexts.at(0) ?? new Uint8Array(),
  });

  expect(built).toStrictEqual({
    id: expect.toBeString(),
    name: 'web',
    ref: 'imp/web:latest',
    digest: expect.stringMatching(/^imp-build-[0-9a-f]{64}$/u),
    source: 'oci',
    createdAt: expect.toBeDate(),
    sizeBytes: expect.toBeNumber(),
    arch: 'x86_64',
    pinned: false,
    aliases: [],
  });

  expect(note.stdout.toString()).toBe('with its size');
});

test('it receives one progress event per keepalive tick while the build is silent, then the image', async () => {
  const ctx = await setupTest();

  const repeat = buildStubRepeat();
  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.workDir, { hello: 'built\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onBuild: async () => {
      await release.promise;

      return {};
    },
  });

  const host = await ctx.startImpd(builder, {
    keepaliveMs: 100,
    keepaliveRepeat: repeat.repeat,
  });

  await mkdir(join(ctx.workDir, 'context'));
  await writeFile(join(ctx.workDir, 'context', 'Dockerfile'), 'FROM scratch\n');

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.workDir, 'context'), '-c', '.']).stdout;
  const progress = mock<(event: ImageBuildProgress) => void>();
  const client = createImpClient({ url: host.url, token: ctx.rootToken });
  const building = client.createImage('web', new Blob([tar]), { onProgress: progress });

  await waitFor(() => {
    expect(progress).toHaveBeenCalledTimes(1);
    expect(repeat.countRunning(100)).toBe(1);
  });

  repeat.tick(100);

  await waitFor(() => {
    expect(progress).toHaveBeenCalledTimes(2);
    expect(repeat.countRunning(100)).toBe(1);
  });

  repeat.tick(100);

  await waitFor(() => {
    expect(progress).toHaveBeenCalledTimes(3);
  });

  const eventsWhileHeld = [...progress.mock.calls];

  release.resolve();

  const built = await building;

  expect(eventsWhileHeld).toStrictEqual([
    [{ type: 'progress', phase: 'build', elapsedMs: 0 }],
    [{ type: 'progress', phase: 'build', elapsedMs: 0 }],
    [{ type: 'progress', phase: 'build', elapsedMs: 0 }],
  ]);

  expect(built.name).toBe('web');
});

test('it stops the build when the caller aborts the stream', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.workDir, { hello: 'built\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onBuild: () => Promise.withResolvers<never>().promise,
  });

  const host = await ctx.startImpd(builder);

  await mkdir(join(ctx.workDir, 'context'));
  await writeFile(join(ctx.workDir, 'context', 'Dockerfile'), 'FROM scratch\n');

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.workDir, 'context'), '-c', '.']).stdout;
  const client = createImpClient({ url: host.url, token: ctx.rootToken });

  const caller = new AbortController();

  const building = client.createImage('web', new Blob([tar]), { signal: caller.signal });

  const build = await waitFor(() => {
    const run = builder.guest.runs.find((candidate) => candidate.argv[1] === 'build');

    invariant(run);

    return run;
  });

  caller.abort();

  await expect(building).rejects.toMatchObject({ name: 'AbortError' });

  const closed = await waitFor(() => {
    expect(build.closed).toBeTrue();

    return build.closed;
  });

  const images = await client.images.list();

  expect(closed).toBeTrue();
  expect(images.map((image) => image.name)).toStrictEqual(['imp-builder']);
});

test('it reports each progress event as it arrives, before the image', async () => {
  const ctx = await setupTest();

  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.workDir, { hello: 'built\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onBuild: async () => {
      await release.promise;

      return {};
    },
  });

  const host = await ctx.startImpd(builder);

  await mkdir(join(ctx.workDir, 'context'));
  await writeFile(join(ctx.workDir, 'context', 'Dockerfile'), 'FROM scratch\n');

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.workDir, 'context'), '-c', '.']).stdout;
  const progress = mock<(event: ImageBuildProgress) => void>();
  const client = createImpClient({ url: host.url, token: ctx.rootToken });
  const building = client.createImage('web', new Blob([tar]), { onProgress: progress });

  await waitFor(() => {
    expect(progress).toHaveBeenLastCalledWith({ type: 'progress', phase: 'build', elapsedMs: 0 });
  });

  const statusWhileBuilding = Bun.peek.status(building);

  release.resolve();

  const built = await building;

  expect(statusWhileBuilding).toBe('pending');

  expect(progress.mock.calls).toStrictEqual([
    [{ type: 'progress', phase: 'build', elapsedMs: 0 }],
    [{ type: 'progress', phase: 'unpack', elapsedMs: 0 }],
  ]);

  expect(built).toStrictEqual({
    id: expect.toBeString(),
    name: 'web',
    ref: 'imp/web:latest',
    digest: expect.stringMatching(/^imp-build-[0-9a-f]{64}$/u),
    source: 'oci',
    createdAt: expect.toBeDate(),
    sizeBytes: expect.toBeNumber(),
    arch: 'x86_64',
    pinned: false,
    aliases: [],
  });
});

test('it throws the ORPCError that ends the stream', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onBuild: () => ({ code: 1, stderr: 'the Dockerfile: no such file: note\n' }),
  });

  const host = await ctx.startImpd(builder);

  await mkdir(join(ctx.workDir, 'context'));
  await writeFile(join(ctx.workDir, 'context', 'Dockerfile'), 'FROM scratch\nCOPY note /\n');

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.workDir, 'context'), '-c', '.']).stdout;
  const client = createImpClient({ url: host.url, token: ctx.rootToken });
  const building = client.createImage('web', new Blob([tar]));

  await expect(building).rejects.toBeInstanceOf(ORPCError);

  await expect(building).rejects.toMatchObject({
    code: 'BUILD_FAILED',
    message: expect.toInclude('the Dockerfile: no such file: note'),
  });

  await expect(building).rejects.toSatisfy((error) => readErrorStatus(error) === 422);
});

test('it throws the refusal of an upload with its data', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const host = await ctx.startImpd(builder);

  network.use(
    http.post('http://impd.test/images/build-context', () =>
      Response.json(
        { code: 'TOO_MANY_REQUESTS', message: 'try again later', data: { retryAfterS: 60 } },
        { status: 429 },
      ),
    ),
    http.all('http://impd.test/*', (info) => host.impd.api.app.handle(info.request)),
  );

  const client = createImpClient({ url: 'http://impd.test/', token: ctx.rootToken });
  const building = client.createImage('web', new Blob(['tar']));

  await expect(building).rejects.toMatchObject({
    code: 'TOO_MANY_REQUESTS',
    data: { retryAfterS: 60 },
    cause: { response: { status: 429 } },
  });
});

test('it stops waiting on the feature check when the caller aborts', async () => {
  network.use(
    http.post('http://impd.test/rpc/system/features', () => Promise.withResolvers<never>().promise),
  );

  const client = createImpClient({ url: 'http://impd.test/', token: 'token' });

  const caller = new AbortController();

  const building = client.createImage('web', new Blob(['tar']), { signal: caller.signal });

  caller.abort();

  await expect(building).rejects.toMatchObject({ name: 'AbortError' });
});

test('it throws INTERNAL_SERVER_ERROR with the status of an upload failure that names no code', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const host = await ctx.startImpd(builder);

  network.use(
    http.post(
      'http://impd.test/images/build-context',
      () => new Response('bad gateway', { status: 502 }),
    ),
    http.all('http://impd.test/*', (info) => host.impd.api.app.handle(info.request)),
  );

  const client = createImpClient({ url: 'http://impd.test/', token: ctx.rootToken });
  const building = client.createImage('web', new Blob(['tar']));

  await expect(building).rejects.toBeInstanceOf(ORPCError);

  await expect(building).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    cause: { response: { status: 502 } },
    message: 'impd answered 502 to the build context upload',
  });
});

test('it throws UNAUTHORIZED for an upload refused with a 401 that names no code', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const host = await ctx.startImpd(builder);

  network.use(
    http.post('http://impd.test/images/build-context', () =>
      Response.json({ error: 'unauthorized' }, { status: 401 }),
    ),
    http.all('http://impd.test/*', (info) => host.impd.api.app.handle(info.request)),
  );

  const client = createImpClient({ url: 'http://impd.test/', token: ctx.rootToken });
  const building = client.createImage('web', new Blob(['tar']));

  await expect(building).rejects.toBeInstanceOf(ORPCError);

  await expect(building).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    cause: { response: { status: 401 } },
    message: 'impd answered 401 to the build context upload',
  });
});

test('it refuses to upload to an impd without the build context upload', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const host = await ctx.startImpd(builder);

  const older = makeStubImpdWithoutFeature(
    (request) => host.impd.api.app.handle(request),
    'buildContextUpload',
  );

  const uploads = mock<(url: string) => void>();

  network.use(
    http.all('http://impd.test/*', (info) => {
      uploads(info.request.url);

      return older(info.request);
    }),
  );

  const client = createImpClient({ url: 'http://impd.test/', token: ctx.rootToken });
  const building = client.createImage('web', new Blob(['tar']));

  await expect(building).rejects.toBeInstanceOf(MissingFeatureError);

  await expect(building).rejects.toMatchObject({
    message:
      'this impd has no build context upload and would answer the upload with not found; nothing was changed',
  });

  expect(uploads.mock.calls.map(([url]) => new URL(url).pathname)).toStrictEqual([
    '/rpc/system/features',
  ]);
});

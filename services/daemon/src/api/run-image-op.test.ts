import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Image } from '@impz/api';
import { buildMockImage } from '@impz/api/test-utils/build-mock-image';
import { readErrorStatus } from '@impz/client';
import { runCommand } from '@impz/process-bun';
import { runChecked } from '@impz/shared/commands/run-checked';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { buildStubImageBuilder } from '@impz/testing/stand-in/images/build-stub-image-builder';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildRefused } from '../core/tables/refused';
import { ImpdError } from '../platform/errors/impd-error';
import { listApiCalls } from '../services/access/storage/list-api-calls';
import { createImage } from '../services/images/storage/create-image';
import { buildMockNewImage } from '../test-utils/imps/build-mock-new-image';
import { createFilesTar } from '../test-utils/imps/create-files-tar';
import { startBuilderImpd } from '../test-utils/imps/start-builder-impd';
import { buildStubRepeat } from '../test-utils/platform/build-stub-repeat';
import { buildImagePaths } from '../vm/storage/build-imp-paths';
import { runImageOp } from './run-image-op';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'image-op-stream-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  return {
    stack,
    directoryPath: directory,
    dataDir: join(directory, 'data'),

    cloneDisk: async (source: string, target: string) => {
      await runChecked(['cp', '--sparse=always', source, target], {}, runCommand);
    },
  };
}

test('it sends progress at once and at each phase, then the image', async () => {
  const clock = { now: 0 };
  const phaseReached = Promise.withResolvers<void>();
  const done = Promise.withResolvers<Image>();
  const image = buildMockImage();

  const events = runImageOp(
    async (_signal, report) => {
      await phaseReached.promise;

      clock.now = 4000;

      report.setPhase('unpack');

      return done.promise;
    },
    {
      firstPhase: 'pull',
      signal: new AbortController().signal,
      keepaliveMs: 10_000,
      now: () => clock.now,
      record: () => {},
    },
  );

  const first = await events.next();

  phaseReached.resolve();

  const second = await events.next();

  done.resolve(image);

  const third = await events.next();

  expect([first.value, second.value, third.value]).toStrictEqual([
    { type: 'progress', phase: 'pull', elapsedMs: 0 },
    { type: 'progress', phase: 'unpack', elapsedMs: 4000 },
    { type: 'image', image },
  ]);
});

test('it records a null failure for work that ends with its image', async () => {
  const records: unknown[] = [];

  await Array.fromAsync(
    runImageOp(() => Promise.resolve(buildMockImage()), {
      firstPhase: 'pull',
      signal: new AbortController().signal,
      keepaliveMs: 10_000,
      now: () => 0,
      record: (failure) => {
        records.push(failure);
      },
    }),
  );

  expect(records).toStrictEqual([null]);
});

test('it repeats the progress at each keepalive while the work is silent', async () => {
  const clock = { now: 0 };
  const keepalive = buildStubRepeat();

  const events = runImageOp(() => Promise.withResolvers<Image>().promise, {
    firstPhase: 'pull',
    signal: new AbortController().signal,
    keepaliveMs: 15_000,
    now: () => clock.now,
    record: () => {},
    repeat: keepalive.repeat,
  });

  await events.next();

  const second = events.next();

  await waitFor(() => {
    expect(keepalive.countRunning(15_000)).toBe(1);
  });

  clock.now = 15_000;

  keepalive.tick(15_000);

  const progress = await second;

  expect(progress.value).toStrictEqual({ type: 'progress', phase: 'pull', elapsedMs: 15_000 });
});

test('it sends progress every 15 s through work silent for 400 s', async () => {
  const clock = { now: 0 };
  const keepalive = buildStubRepeat();

  const events = runImageOp(() => Promise.withResolvers<Image>().promise, {
    firstPhase: 'pull',
    signal: new AbortController().signal,
    keepaliveMs: 15_000,
    now: () => clock.now,
    record: () => {},
    repeat: keepalive.repeat,
  });

  await events.next();

  const progress: unknown[] = [];

  for (const tick of Array.from({ length: 27 }, (_, index) => index + 1)) {
    const next = events.next();

    await waitFor(() => {
      expect(keepalive.countRunning(15_000)).toBe(1);
    });

    clock.now = tick * 15_000;

    keepalive.tick(15_000);

    const event = await next;

    progress.push(event.value);
  }

  expect(progress).toStrictEqual(
    Array.from({ length: 27 }, (_, index) => ({
      type: 'progress',
      phase: 'pull',
      elapsedMs: (index + 1) * 15_000,
    })),
  );
});

test('it throws the failure through the stream and records what was thrown', async () => {
  const records: unknown[] = [];

  const failure = new Error('pull denied');

  const collected = Array.fromAsync(
    runImageOp(() => Promise.reject(failure), {
      firstPhase: 'pull',
      signal: new AbortController().signal,
      keepaliveMs: 10_000,
      now: () => 0,
      record: (recorded) => {
        records.push(recorded);
      },
    }),
  );

  await expect(collected).rejects.toBe(failure);

  expect(records).toStrictEqual([failure]);
});

test('it writes no audit row when the client leaves before the work ends', async () => {
  const records: unknown[] = [];

  const events = runImageOp(() => Promise.withResolvers<Image>().promise, {
    firstPhase: 'pull',
    signal: new AbortController().signal,
    keepaliveMs: 10_000,
    now: () => 0,
    record: (failure) => {
      records.push(failure);
    },
  });

  await events.next();
  await events.return(undefined);

  expect(records).toStrictEqual([]);
});

test('it writes the audit row of work the client left once the work ends', async () => {
  const recorded = Promise.withResolvers<unknown>();
  const done = Promise.withResolvers<Image>();

  const events = runImageOp(() => done.promise, {
    firstPhase: 'pull',
    signal: new AbortController().signal,
    keepaliveMs: 10_000,
    now: () => 0,
    record: (failure) => {
      recorded.resolve(failure);
    },
  });

  await events.next();
  await events.return(undefined);

  done.resolve(buildMockImage());

  await expect(recorded.promise).resolves.toBeNull();
});

test('it stops the keepalive timer once the work ends', async () => {
  const done = Promise.withResolvers<Image>();
  const keepalive = buildStubRepeat();

  const events = runImageOp(() => done.promise, {
    firstPhase: 'pull',
    signal: new AbortController().signal,
    keepaliveMs: 10_000,
    now: () => 0,
    record: () => {},
    repeat: keepalive.repeat,
  });

  await events.next();

  const imageEvent = events.next();

  await waitFor(() => {
    expect(keepalive.countRunning(10_000)).toBe(1);
  });

  done.resolve(buildMockImage());

  await imageEvent;

  expect(keepalive.countRunning(10_000)).toBe(0);
});

test('it stops the keepalive timer of a wait the next phase ends', async () => {
  const phases: ((phase: 'unpack') => void)[] = [];
  const keepalive = buildStubRepeat();

  const events = runImageOp(
    (_signal, report) => {
      phases.push(report.setPhase);

      return Promise.withResolvers<Image>().promise;
    },
    {
      firstPhase: 'pull',
      signal: new AbortController().signal,
      keepaliveMs: 10_000,
      now: () => 0,
      record: () => {},
      repeat: keepalive.repeat,
    },
  );

  await events.next();

  const next = events.next();

  const setPhase = await waitFor(() => {
    invariant(phases[0]);

    return phases[0];
  });

  await waitFor(() => {
    expect(keepalive.countRunning(10_000)).toBe(1);
  });

  setPhase('unpack');

  await next;

  expect(keepalive.countRunning(10_000)).toBe(0);
});

test('it sends the build output as log events in order, before the image', async () => {
  const image = buildMockImage();

  const events = await Array.fromAsync(
    runImageOp(
      (_signal, report) => {
        report.output.emitLog('#4 [2/3] RUN make all');
        report.output.emitLog('#4 cc -o widget main.c');

        return Promise.resolve(image);
      },
      {
        firstPhase: 'build',
        signal: new AbortController().signal,
        keepaliveMs: 10_000,
        now: () => 0,
        record: () => {},
        logs: true,
      },
    ),
  );

  expect(events).toStrictEqual([
    { type: 'progress', phase: 'build', elapsedMs: 0 },
    { type: 'log', text: '#4 [2/3] RUN make all', droppedLines: 0 },
    { type: 'log', text: '#4 cc -o widget main.c', droppedLines: 0 },
    { type: 'image', image },
  ]);
});

test('it ends the stream of refused work with the refusal, after its output, and records it', async () => {
  const refused = buildRefused('BUILD_FAILED', 'make failed');
  const recorded: unknown[] = [];

  const events = runImageOp(
    (_signal, report) => {
      report.output.emitLog('#4 cc -o widget main.c');

      return Promise.resolve(refused);
    },
    {
      firstPhase: 'build',
      signal: new AbortController().signal,
      keepaliveMs: 10_000,
      now: () => 0,
      record: (failure) => {
        recorded.push(failure);
      },
      logs: true,
    },
  );

  const first = await events.next();
  const second = await events.next();
  const last = await events.next();

  expect([first, second, last]).toStrictEqual([
    { done: false, value: { type: 'progress', phase: 'build', elapsedMs: 0 } },
    { done: false, value: { type: 'log', text: '#4 cc -o widget main.c', droppedLines: 0 } },
    { done: true, value: refused },
  ]);

  expect(recorded).toStrictEqual([refused]);
});

test('it sends progress with the step the build reached while it runs', async () => {
  const done = Promise.withResolvers<Image>();
  const reports: ((step: string) => void)[] = [];

  const events = runImageOp(
    (_signal, report) => {
      reports.push(report.output.setStep);

      return done.promise;
    },
    {
      firstPhase: 'build',
      signal: new AbortController().signal,
      keepaliveMs: 10_000,
      now: () => 0,
      record: () => {},
    },
  );

  await events.next();

  const next = events.next();

  const setStep = await waitFor(() => {
    invariant(reports[0]);

    return reports[0];
  });

  setStep('[3/3] RUN make install');

  const second = await next;

  done.resolve(buildMockImage());

  expect(second.value).toStrictEqual({
    type: 'progress',
    phase: 'build',
    elapsedMs: 0,
    step: '[3/3] RUN make install',
  });
});

test('it holds at most 1 MiB of build output for a client that has not read, and counts what it dropped', async () => {
  const image = buildMockImage();

  const events = await Array.fromAsync(
    runImageOp(
      (_signal, report) => {
        for (let line = 0; line < 4096; line += 1) {
          report.output.emitLog('x'.repeat(8000));
        }

        return Promise.resolve(image);
      },
      {
        firstPhase: 'build',
        signal: new AbortController().signal,
        keepaliveMs: 10_000,
        now: () => 0,
        record: () => {},
        logs: true,
      },
    ),
  );

  const kept = events.filter((event) => event.type === 'log' && event.text.startsWith('x'));

  expect(kept).toHaveLength(Math.floor(1024 ** 2 / 8000));

  expect(events.at(-2)).toStrictEqual({
    type: 'log',
    text: `imp: ${String(4096 - kept.length)} lines of build output dropped: the client read them more slowly than the build wrote them`,
    droppedLines: 4096 - kept.length,
  });

  expect(events.at(-1)).toStrictEqual({ type: 'image', image });
});

test('it sends no log events to a client that did not ask for them', async () => {
  const image = buildMockImage();

  const events = await Array.fromAsync(
    runImageOp(
      (_signal, report) => {
        report.output.emitLog('#4 cc -o widget main.c');

        return Promise.resolve(image);
      },
      {
        firstPhase: 'build',
        signal: new AbortController().signal,
        keepaliveMs: 10_000,
        now: () => 0,
        record: () => {},
      },
    ),
  );

  expect(events).toStrictEqual([
    { type: 'progress', phase: 'build', elapsedMs: 0 },
    { type: 'image', image },
  ]);
});

test('it streams the phases of an add, then the image', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'hi' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const stream = await harness.client.images.addStream({ ref: 'busybox:1.37', name: 'box' });
  const events = await Array.fromAsync(stream);

  const phases = events.flatMap((event) => (event.type === 'progress' ? [event.phase] : []));

  expect(phases.filter((phase, index) => phases[index - 1] !== phase)).toStrictEqual([
    'pull',
    'unpack',
  ]);

  expect(events.at(-1)).toMatchObject({
    type: 'image',
    image: { name: 'box', createdAt: expect.any(Date) },
  });
});

test('it audits a streamed add as ok once it ends', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'hi' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const stream = await harness.client.images.addStream({ ref: 'busybox:1.37', name: 'box' });

  await Array.fromAsync(stream);

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(harness.db, null, 100, null);

    const adds = rows.filter((row) => row.procedure === 'images.addStream');

    expect(adds).not.toBeEmpty();

    return adds;
  });

  expect(calls.map((row) => [row.outcome, row.imp ?? null])).toStrictEqual([['ok', null]]);
});

test("it keeps the reference a streamed add's pull resolved in its audit row", async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'hi' })],
    repoDigest: `sha256:${'d'.repeat(64)}`,
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const stream = await harness.client.images.addStream({ ref: 'busybox', name: 'box' });

  await Array.fromAsync(stream);

  const details = await waitFor(async () => {
    const rows = await listApiCalls(harness.db, null, 100, null);

    const adds = rows.filter((row) => row.procedure === 'images.addStream');

    expect(adds).not.toBeEmpty();

    return adds.map((row) => row.detail);
  });

  expect(details).toStrictEqual([`busybox@sha256:${'d'.repeat(64)}`]);
});

test('it streams the copy of a template and audits it with its imp', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(harness.db, image);
  await createReadyImp(harness.client, { name: 'source', image: 'base' });

  const stream = await harness.client.images.addStream({ imp: 'source', name: 'tpl' });
  const events = await Array.fromAsync(stream);

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(harness.db, null, 100, null);

    const adds = rows.filter((row) => row.procedure === 'images.addStream');

    expect(adds).not.toBeEmpty();

    return adds;
  });

  expect([
    ...new Set(events.flatMap((event) => (event.type === 'progress' ? [event.phase] : []))),
  ]).toStrictEqual(['copy']);

  expect(events.at(-1)).toMatchObject({ type: 'image', image: { name: 'tpl', source: 'imp' } });
  expect(calls.map((row) => [row.outcome, row.imp ?? null])).toStrictEqual([['ok', 'source']]);
});

test('it throws a failed add through the stream with a code that keeps its message out', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { tag: 'no space left on device' },
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const stream = await harness.client.images.addStream({ ref: 'busybox:1.37' });

  const adding = Array.fromAsync(stream);

  await expect(adding).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  await expect(adding).rejects.not.toThrow('no space left on device');
});

test('it audits a failed streamed add with its code', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { tag: 'no space left on device' },
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const stream = await harness.client.images.addStream({ ref: 'busybox:1.37' });

  await expect(Array.fromAsync(stream)).rejects.toThrow();

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(harness.db, null, 100, null);

    const adds = rows.filter((row) => row.procedure === 'images.addStream');

    expect(adds).not.toBeEmpty();

    return adds;
  });

  expect(calls.map((row) => [row.outcome, row.imp ?? null])).toStrictEqual([
    ['INTERNAL_SERVER_ERROR', null],
  ]);
});

test('it refuses a streamed add to a read token and audits the refusal', async () => {
  const ctx = await setupTest();
  const harness = await startTestImpd(ctx.stack, { dataDir: ctx.dataDir });
  const made = await harness.client.tokens.create({ name: 'reader', scope: 'read' });

  const reader = harness.buildClient(made.secret);
  const adding = reader.images.addStream({ ref: 'busybox:1.37' });

  await expect(adding).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(harness.db, null, 100, null);

    const adds = rows.filter((row) => row.procedure === 'images.addStream');

    expect(adds).not.toBeEmpty();

    return adds;
  });

  expect(calls.map((row) => row.outcome)).toStrictEqual(['FORBIDDEN']);
});

test('it refuses a streamed build to a read token and audits the refusal', async () => {
  const ctx = await setupTest();
  const harness = await startTestImpd(ctx.stack, { dataDir: ctx.dataDir });
  const made = await harness.client.tokens.create({ name: 'reader', scope: 'read' });

  const reader = harness.buildClient(made.secret);
  const building = reader.images.buildStream({ contextDir: '/srv/ctx', name: 'web' });

  await expect(building).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(harness.db, null, 100, null);

    const builds = rows.filter((row) => row.procedure === 'images.buildStream');

    expect(builds).not.toBeEmpty();

    return builds;
  });

  expect(calls.map((row) => row.outcome)).toStrictEqual(['FORBIDDEN']);
});

test('it streams the pack, then the build, of a build from a directory', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.directoryPath, 'context');

  await mkdir(contextDir);
  await writeFile(join(contextDir, 'Dockerfile'), 'FROM scratch\n');

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onBuild: () => Promise.withResolvers<never>().promise,
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const client = new AbortController();

  const events = await harness.client.images.buildStream(
    { contextDir, name: 'web' },
    { signal: client.signal },
  );

  const first = await events.next();
  const second = await events.next();

  client.abort();

  expect(first.value).toStrictEqual({
    type: 'progress',
    phase: 'pack',
    elapsedMs: expect.any(Number),
  });

  expect(second.value).toStrictEqual({
    type: 'progress',
    phase: 'build',
    elapsedMs: expect.any(Number),
  });
});

test('it ends a streamed build from a directory that fails inside impd with the reason', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.directoryPath, 'context');

  await mkdir(contextDir);
  await writeFile(join(contextDir, 'Dockerfile'), 'FROM scratch\n');

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { create: 'no space left on device' },
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const events = await harness.client.images.buildStream({ contextDir, name: 'web' });

  await expect(Array.fromAsync(events)).rejects.toMatchObject({
    code: 'BUILD_FAILED',
    message: 'docker create in the builder: no space left on device',
  });
});

test('it stops the builder build of a streamed build whose client goes, and audits it', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.directoryPath, 'context');

  await mkdir(contextDir);
  await writeFile(join(contextDir, 'Dockerfile'), 'FROM scratch\n');

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onBuild: () => Promise.withResolvers<never>().promise,
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const client = new AbortController();

  const events = await harness.client.images.buildStream(
    { contextDir, name: 'web' },
    { signal: client.signal },
  );

  await events.next();

  const build = await waitFor(() => {
    const run = builder.guest.runs.find((candidate) => candidate.argv[1] === 'build');

    invariant(run);

    return run;
  });

  client.abort();

  const outcomes = await waitFor(async () => {
    const rows = await listApiCalls(harness.db, null, 100, null);

    const builds = rows.filter((row) => row.procedure === 'images.buildStream');

    expect(builds).not.toBeEmpty();
    expect(build.closed).toBeTrue();

    return builds.map((row) => row.outcome);
  });

  expect(outcomes).toStrictEqual(['INTERNAL_SERVER_ERROR']);
});

test('it stops the builder pull of a streamed add whose client goes, and audits it', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => Promise.withResolvers<never>().promise,
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const client = new AbortController();

  const events = await harness.client.images.addStream(
    { ref: 'registry.test/big:1' },
    { signal: client.signal },
  );

  await events.next();

  const pull = await waitFor(() => {
    const run = builder.guest.runs.find((candidate) => candidate.argv[1] === 'pull');

    invariant(run);

    return run;
  });

  client.abort();

  const outcomes = await waitFor(async () => {
    const rows = await listApiCalls(harness.db, null, 100, null);

    const adds = rows.filter((row) => row.procedure === 'images.addStream');

    expect(adds).not.toBeEmpty();
    expect(pull.closed).toBeTrue();

    return adds.map((row) => row.outcome);
  });

  expect(outcomes).toStrictEqual(['INTERNAL_SERVER_ERROR']);
});

test('it stops the builder build of a plain build whose client goes', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.directoryPath, 'context');

  await mkdir(contextDir);
  await writeFile(join(contextDir, 'Dockerfile'), 'FROM scratch\n');

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onBuild: () => Promise.withResolvers<never>().promise,
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const client = new AbortController();

  const building = harness.client.images.build(
    { contextDir, name: 'web' },
    { signal: client.signal },
  );

  const build = await waitFor(() => {
    const run = builder.guest.runs.find((candidate) => candidate.argv[1] === 'build');

    invariant(run);

    return run;
  });

  client.abort();

  await expect(building).rejects.toThrow();

  const closed = await waitFor(() => {
    expect(build.closed).toBeTrue();

    return build.closed;
  });

  expect(closed).toBeTrue();
});

test('it stops the builder pull of a plain add whose client goes, and audits it', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => Promise.withResolvers<never>().promise,
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const client = new AbortController();

  const adding = harness.client.images.add(
    { ref: 'busybox:1.37', name: 'box' },
    { signal: client.signal },
  );

  const pull = await waitFor(() => {
    const run = builder.guest.runs.find((candidate) => candidate.argv[1] === 'pull');

    invariant(run);

    return run;
  });

  client.abort();

  await expect(adding).rejects.toThrow();

  const outcomes = await waitFor(async () => {
    const rows = await listApiCalls(harness.db, null, 100, null);

    const adds = rows.filter((row) => row.procedure === 'images.add');

    expect(adds).not.toBeEmpty();
    expect(pull.closed).toBeTrue();

    return adds.map((row) => row.outcome);
  });

  expect(outcomes).toStrictEqual(['INTERNAL_SERVER_ERROR']);
});

test('it ends a streamed add that fails after its first event with the declared error, its data and its status', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () =>
      Promise.reject(
        new ImpdError('DISK_FULL', {
          message: 'the pull needs 3 bytes more than the host has free',
          data: { availableBytes: 1, reserveBytes: 2, requestedBytes: 6 },
        }),
      ),
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    cloneDisk: ctx.cloneDisk,
  });

  const events = await harness.client.images.addStream({ ref: 'registry.test/big:1' });
  const first = await events.next();

  const next = events.next();

  await expect(next).rejects.toMatchObject({
    defined: true,
    code: 'DISK_FULL',
    message: 'the pull needs 3 bytes more than the host has free',
    data: { availableBytes: 1, reserveBytes: 2, requestedBytes: 6 },
  });

  await expect(next).rejects.toSatisfy((error) => readErrorStatus(error) === 507);

  expect(first.value).toMatchObject({ type: 'progress', phase: 'pull' });
});

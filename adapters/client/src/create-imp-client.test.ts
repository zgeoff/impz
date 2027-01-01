import { expect, expectTypeOf, mock, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { publicParts } from '@impz/api';
import { buildStubImageBuilder, createFilesTar, startBuilderImpd } from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ORPCError } from '@orpc/client';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import { HttpResponse, http } from 'msw';
import { readErrorStatus } from './connection/read-error-status';
import { createImpClient } from './create-imp-client';
import type { ImpClient } from './create-imp-client';
import { CLIENT_VERSION } from './features/check-server';
import { makeStubImpdWithNewReason } from './test-utils/make-stub-impd-with-new-reason';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = 'root-token';

  const workDir = await mkdtemp(join(tmpdir(), 'imp-client-engine-'));

  stack.defer(() => rm(workDir, { recursive: true, force: true }));

  const client = createImpClient({ url: 'http://impd.test/', token: rootToken });

  const startImpd = async (env: Readonly<Record<string, string>> = {}) => {
    const harness = await startTestImpd(stack, { rootToken, env });

    network.use(
      http.all('http://impd.test/*', (info) => harness.impd.api.app.handle(info.request)),
    );

    return harness;
  };

  const startBuildImpd = async (builder: Parameters<typeof startBuilderImpd>[1]) => {
    const harness = await startBuilderImpd(stack, builder, { rootToken });

    network.use(
      http.all('http://impd.test/*', (info) => harness.impd.api.app.handle(info.request)),
    );

    return harness;
  };

  return { client, startImpd, startBuildImpd, workDir, rootToken };
}

test('#createImpClient calls the contract under the base url with the bearer token', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  const paths = mock<(path: string) => void>();

  network.use(
    http.all('http://impd.test/*', (info) => {
      paths(new URL(info.request.url).pathname);

      return harness.impd.api.app.handle(info.request);
    }),
  );

  await createReadyImp(harness.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev', waitSeconds: 25 });

  const listed = await ctx.client.imps.list();

  expect(listed).toMatchObject([{ name: 'dev', state: 'sleeping' }]);
  expect(paths.mock.calls).toStrictEqual([['/rpc/imps/sleep'], ['/rpc/imps/list']]);
});

test('#createImpClient rejects a call with a wrong token as UNAUTHORIZED', async () => {
  const ctx = await setupTest();

  await ctx.startImpd();

  const client = createImpClient({ url: 'http://impd.test/', token: 'wrong' });

  await expect(client.system.info()).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    cause: { response: { status: 401 } },
  });
});

test('#createImpClient names the plain 401 that impd answers outside oRPC UNAUTHORIZED, with its status', async () => {
  network.use(
    http.post('http://impd.test/rpc/system/info', () =>
      HttpResponse.json({ error: 'unauthorized' }, { status: 401 }),
    ),
  );

  const client = createImpClient({ url: 'http://impd.test/', token: 'wrong' });
  const call = client.system.info();

  await expect(call).rejects.toBeInstanceOf(ORPCError);
  await expect(call).rejects.toMatchObject({ code: 'UNAUTHORIZED', defined: false });
  await expect(call).rejects.toSatisfy((error) => readErrorStatus(error) === 401);
});

test('#createImpClient calls the contract with the query string of the base url', async () => {
  const received = mock<(url: string) => void>();

  network.use(
    http.post('http://impd.test/prefix/rpc/imps/list', (info) => {
      received(info.request.url);

      return HttpResponse.json({ json: [] });
    }),
  );

  const client = createImpClient({
    url: 'http://impd.test/prefix?route=blue',
    token: 'root-token',
  });

  await client.imps.list();

  expect(received).toHaveBeenCalledExactlyOnceWith(
    'http://impd.test/prefix/rpc/imps/list?route=blue',
  );
});

test('#createImpClient rejects a redirect with its status, and sends the token to no other host', async () => {
  const redirected = mock<(authorization: string | null) => void>();

  network.use(
    http.post(
      'http://impd.test/rpc/imps/list',
      () =>
        new HttpResponse(null, {
          status: 307,
          headers: { location: 'http://other.test/rpc/imps/list' },
        }),
    ),
    http.post('http://other.test/rpc/imps/list', (info) => {
      redirected(info.request.headers.get('authorization'));

      return HttpResponse.json({ json: [] });
    }),
  );

  const client = createImpClient({ url: 'http://impd.test/', token: 'root-token' });

  await expect(client.imps.list()).rejects.toMatchObject({
    code: 'UNEXPECTED_ANSWER',
    message: 'impd answered with 307',
    cause: { response: { status: 307 } },
  });

  expect(redirected).not.toHaveBeenCalled();
});

test('#createImpClient rejects a redirect that a browser hides, in place of an empty output', async () => {
  const hiddenRedirect = Object.defineProperties(new Response(null), {
    type: { value: 'opaqueredirect' },
    status: { value: 0 },
  });

  const client = createImpClient({
    url: 'http://in-process.test',
    token: 'root-token',
    fetch: () => Promise.resolve(hiddenRedirect),
  });

  await expect(client.imps.list()).rejects.toMatchObject({
    code: 'UNEXPECTED_ANSWER',
    message: 'impd answered with a redirect',
    cause: { response: { status: 0 } },
  });
});

test('#createImpClient rejects a procedure impd does not have as an unknown procedure', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  network.use(
    http.all('http://impd.test/*', (info) =>
      harness.impd.api.app.handle(
        new Request(
          info.request.url.replace('/rpc/events/stream', '/rpc/events/retired'),
          info.request,
        ),
      ),
    ),
  );

  await expect(ctx.client.events.stream({ after: 0, logID: 'log-a' })).rejects.toMatchObject({
    name: 'UnknownProcedureError',
    procedure: 'events.stream',
    message: 'impd has no procedure events.stream',
  });
});

test('it exposes the Commands namespaces only when Commands is declared', () => {
  type Groups = Extract<keyof ImpClient, 'exec' | 'files'>;

  type Expected = 'commands' extends keyof typeof publicParts ? 'exec' | 'files' : never;

  expectTypeOf<Groups>().toEqualTypeOf<Expected>();
});

test('#createImpClient reports a missing exec ticket procedure without opening a socket', async () => {
  const fetch = mock(() => Promise.resolve(new Response('Not Found', { status: 404 })));

  const connect = mock(() => {
    throw new Error('No exec ticket was issued');
  });

  const client = createImpClient({ url: 'http://impd.test', token: 'root-token', fetch, connect });

  await expect(client.openExec('dev', ['true'])).rejects.toMatchObject({
    name: 'UnknownProcedureError',
    procedure: 'exec.ticket',
    message: 'impd has no procedure exec.ticket',
  });

  const ticketCalls = 'exec' in client ? 1 : 0;

  expect(fetch).toHaveBeenCalledTimes(ticketCalls);
  expect(connect).not.toHaveBeenCalled();
});

test('#createImpClient keeps the code, message, data and status of impd’s NOT_FOUND for an imp it does not have', async () => {
  const ctx = await setupTest();

  await ctx.startImpd();

  await expect(ctx.client.imps.get({ name: 'ghost' })).rejects.toMatchObject({
    defined: true,
    code: 'NOT_FOUND',
    message: 'imp ghost not found',
    data: { kind: 'imp', name: 'ghost' },
    cause: { response: { status: 404 } },
  });
});

test('#requireAwake wakes a sleeping imp', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'asleep' });

  await ctx.client.imps.sleep({ name: 'asleep', waitSeconds: 25 });

  const woken = await ctx.client.requireAwake('asleep');

  expect(woken.state).toBe('running');
});

test('#requireAwake boots a stopped imp', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'off' });

  await ctx.client.imps.stop({ name: 'off', waitSeconds: 25 });

  const booted = await ctx.client.requireAwake('off');

  expect(booted.state).toBe('running');
});

test('#requireAwake answers a running imp as it is', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const awake = await ctx.client.requireAwake('dev');

  expect(awake.state).toBe('running');
});

test('#requireAwake refuses an imp in error with INVALID_STATE', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  harness.fake.queue('boot', 'fail');

  await createReadyImp(ctx.client, { name: 'dev' }).catch(() => null);

  await expect(ctx.client.requireAwake('dev')).rejects.toMatchObject({
    code: 'INVALID_STATE',
    data: { state: 'error' },
  });
});

test('#requireAwake restarts an imp in error when told to', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  harness.fake.queue('boot', 'fail');

  await createReadyImp(ctx.client, { name: 'dev' }).catch(() => null);

  const restarted = await ctx.client.requireAwake('dev', { restartError: true });

  expect(restarted.state).toBe('running');
});

test('#requireAwake passes RAM_BUDGET_EXCEEDED on after one wake', async () => {
  const ctx = await setupTest();

  const harness = await ctx.startImpd({
    IMP_RAM_BUDGET_MIB: '600',
    IMP_DEFAULT_MEMORY_MIB: '512',
    IMP_BOOT_RESERVE_PERCENT: '100',
  });

  await harness.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'a' });

  await ctx.client.imps.stop({ name: 'a', waitSeconds: 25 });

  const other = await createReadyImp(ctx.client, { name: 'b' });

  onTestFinished(harness.imps.tracker.open(other.id, 'exec'));

  const paths = mock<(path: string) => void>();

  network.use(
    http.all('http://impd.test/*', (info) => {
      paths(new URL(info.request.url).pathname);

      return harness.impd.api.app.handle(info.request);
    }),
  );

  const waking = ctx.client.requireAwake('a', { retryUnavailable: { attempts: 3, delayMs: 1 } });

  await expect(waking).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: { budgetMib: 600, requestedMib: 512 },
  });

  expect(paths).toHaveBeenCalledExactlyOnceWith('/rpc/imps/wake');
});

test('#requireAwake rejects with SERVICE_UNAVAILABLE while impd stops', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await harness.imps.sleepAllImps();

  await expect(ctx.client.requireAwake('dev')).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
});

test('#requireAwake waits out a stopping impd for the one that replaces it when asked to', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  const stopping = harness.impd;

  await createReadyImp(ctx.client, { name: 'dev' });

  await stopping.imps.sleepAllImps();

  const replacement = await harness.restartImpd();

  const wakes = mock<(impd: string, status: number) => void>();

  network.use(
    http.post(
      'http://impd.test/rpc/imps/wake',
      async (info) => {
        const answer = await stopping.api.app.handle(info.request);

        wakes('stopping', answer.status);

        return answer;
      },
      { once: true },
    ),
    http.post('http://impd.test/rpc/imps/wake', async (info) => {
      const answer = await replacement.api.app.handle(info.request);

      wakes('replacement', answer.status);

      return answer;
    }),
  );

  const imp = await ctx.client.requireAwake('dev', {
    retryUnavailable: { attempts: 2, delayMs: 1 },
  });

  expect(imp.state).toBe('running');

  expect(wakes.mock.calls).toStrictEqual([
    ['stopping', 503],
    ['replacement', 200],
  ]);
});

test('#requireAwake rejects with the TypeError of an impd it cannot reach', async () => {
  const client = createImpClient({
    url: `http://127.0.0.1:${String(claimFreePorts(1).take())}/`,
    token: 'root-token',
  });

  await expect(client.requireAwake('dev')).rejects.toBeInstanceOf(TypeError);
});

test('#requireAwake retries an impd it cannot reach when asked to', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev', waitSeconds: 25 });

  network.use(
    http.post('http://impd.test/rpc/imps/wake', () => HttpResponse.error(), { once: true }),
    http.post('http://impd.test/rpc/imps/wake', () => HttpResponse.error(), { once: true }),
  );

  const imp = await ctx.client.requireAwake('dev', {
    retryUnavailable: { attempts: 2, delayMs: 1 },
  });

  expect(imp.state).toBe('running');
});

test('#requireAwake rejects with the abort reason when aborted while it waits to retry', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev', waitSeconds: 25 });

  const wakes = mock<() => void>();

  const abort = new AbortController();
  const reason = new Error('gave up');

  network.use(
    http.post('http://impd.test/rpc/imps/wake', () => {
      wakes();

      return HttpResponse.error();
    }),
  );

  const waking = ctx.client.requireAwake('dev', {
    retryUnavailable: { attempts: 3, delayMs: 60_000 },
    signal: abort.signal,
  });

  await waitFor(() => {
    expect(wakes).toHaveBeenCalledOnce();
  });

  abort.abort(reason);

  await expect(waking).rejects.toBe(reason);

  expect(wakes).toHaveBeenCalledOnce();
});

test('#requireAwake rejects with the reason of a signal that already aborted', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const reason = new Error('gave up');

  await expect(ctx.client.requireAwake('dev', { signal: AbortSignal.abort(reason) })).rejects.toBe(
    reason,
  );
});

test('#checkServer reports both versions, that they are compatible, and the info it read', async () => {
  const ctx = await setupTest();

  await ctx.startImpd();

  const check = await ctx.client.checkServer();

  expect(check).toMatchObject({
    clientVersion: CLIENT_VERSION,
    serverVersion: CLIENT_VERSION,
    compatible: true,
    info: { version: CLIENT_VERSION, features: { sessionOffsets: true } },
  });
});

test('#checkServer rejects at the abort of its signal when impd never answers', async () => {
  const ctx = await setupTest();

  const answer = mock(() => Promise.withResolvers<Response>().promise);

  network.use(http.post('http://impd.test/rpc/system/info', answer));

  const stopped = new AbortController();
  const reason = new Error('gave up');

  const check = ctx.client.checkServer({ signal: stopped.signal });

  await waitFor(() => {
    expect(answer).toHaveBeenCalledOnce();
  });

  stopped.abort(reason);

  await expect(check).rejects.toBe(reason);
});

test('#images.addStream hands on each progress event, then the image', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.workDir, { hello: 'from busybox\n' })],
    repoDigest: `sha256:${'d'.repeat(64)}`,
  });

  await ctx.startBuildImpd(builder);

  const events = await ctx.client.images.addStream({ ref: 'busybox:1.37', name: 'box' });
  const received = await Array.fromAsync(events);

  expect(received).toStrictEqual([
    { type: 'progress', phase: 'pull', elapsedMs: expect.toBeNumber() },
    { type: 'progress', phase: 'unpack', elapsedMs: expect.toBeNumber() },
    {
      type: 'image',
      image: {
        id: expect.toBeString(),
        name: 'box',
        ref: 'busybox:1.37',
        digest: `sha256:${'d'.repeat(64)}`,
        source: 'oci',
        createdAt: expect.toBeDate(),
        sizeBytes: expect.toBeNumber(),
        arch: expect.toBeOneOf(['x86_64', 'arm64']),
        pinned: false,
        aliases: [],
      },
    },
  ]);
});

test('#images.addStream throws the ORPCError of an add that impd refuses', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'d'.repeat(64)}`,
  });

  await ctx.startBuildImpd(builder);

  const events = await ctx.client.images.addStream({ ref: 'busybox:1.37', name: 'imp-builder' });

  const reading = Array.fromAsync(events);

  await expect(reading).rejects.toBeInstanceOf(ORPCError);

  await expect(reading).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.toInclude("the image name imp-builder is impd's"),
  });
});

test('#images.buildStream hands on each progress event as it comes, then the image', async () => {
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

  await ctx.startBuildImpd(builder);

  await mkdir(join(ctx.workDir, 'context'));
  await writeFile(join(ctx.workDir, 'context', 'Dockerfile'), 'FROM scratch\n');

  const events = await ctx.client.images.buildStream({
    contextDir: join(ctx.workDir, 'context'),
    name: 'web',
  });

  const received: unknown[] = [];

  const reading = (async () => {
    for await (const event of events) {
      received.push(event);
    }
  })();

  await waitFor(() => {
    expect(received).toPartiallyContain({ type: 'progress', phase: 'build' });
  });

  const statusWhileBuilding = Bun.peek.status(reading);

  release.resolve();

  await reading;

  expect(statusWhileBuilding).toBe('pending');

  expect(received).toStrictEqual([
    { type: 'progress', phase: 'pack', elapsedMs: expect.toBeNumber() },
    { type: 'progress', phase: 'build', elapsedMs: expect.toBeNumber() },
    { type: 'progress', phase: 'unpack', elapsedMs: expect.toBeNumber() },
    {
      type: 'image',
      image: {
        id: expect.toBeString(),
        name: 'web',
        ref: 'imp/web:latest',
        digest: expect.stringMatching(/^imp-build-[0-9a-f]{64}$/u),
        source: 'oci',
        createdAt: expect.toBeDate(),
        sizeBytes: expect.toBeNumber(),
        arch: expect.toBeOneOf(['x86_64', 'arm64']),
        pinned: false,
        aliases: [],
      },
    },
  ]);
});

// oRPC checks outputs on the server, not in the client, so a reason this
// client does not know passes through.
test('#events.stream passes on an event whose reason this client does not know', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  const newer = makeStubImpdWithNewReason(
    (request) => harness.impd.api.app.handle(request),
    'from-the-future',
  );

  network.use(http.all('http://impd.test/*', (info) => newer(info.request)));

  await createReadyImp(ctx.client, { name: 'dev' });

  const snapshot = await ctx.client.events.snapshot();
  const events = await ctx.client.events.stream(snapshot.position);

  const reading = events[Symbol.asyncIterator]();

  onTestFinished(() => reading.return?.());

  await ctx.client.imps.sleep({ name: 'dev', waitSeconds: 25 });

  const changed = await reading.next();

  expect(changed.value).toMatchObject({
    ev: 'ImpChanged',
    reason: 'from-the-future',
    imp: { name: 'dev' },
  });
});

test('#createImpClient fails a call that sends a field the procedure does not define, and names it', async () => {
  const ctx = await setupTest();
  const harness = await ctx.startImpd();

  await harness.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const input = { name: 'dev', scopes: { kind: 'github-app' } };

  const [outcome] = await Promise.allSettled([ctx.client.imps.get(input)]);

  expect(outcome).toMatchObject({
    status: 'rejected',
    reason: {
      code: 'BAD_REQUEST',
      data: { issues: [{ message: 'Unrecognized key: "scopes"', path: [] }] },
    },
  });
});

test('#createImpClient fails a call that sends a field that an object inside its input does not define', async () => {
  const ctx = await setupTest();

  await ctx.startImpd();

  const input = { name: 'dev', policy: { mode: 'open' as const, permissions: 'read' } };

  const [outcome] = await Promise.allSettled([ctx.client.imps.setPolicy(input)]);

  expect(outcome).toMatchObject({
    status: 'rejected',
    reason: {
      code: 'BAD_REQUEST',
      data: { issues: [{ message: 'Unrecognized key: "permissions"', path: ['policy'] }] },
    },
  });
});

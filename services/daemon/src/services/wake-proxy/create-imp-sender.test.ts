import { expect, mock, test } from 'bun:test';
import { setImmediate } from 'node:timers/promises';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { buildMockCoreImp } from '../../test-utils/core/build-mock-core-imp';
import { buildMockImpRoute } from '../../test-utils/services/build-mock-imp-route';
import { createConnections } from './create-connections';
import { createImpSender } from './create-imp-sender';
import type { Forward, OpenedGuest } from './types';

function setupTest() {
  const imp = {
    ...buildMockCoreImp({
      id: 'guest-1',
      name: 'orchard',
      project: null,
      slot: 4,
      servicePorts: { web: 8081 },
    }),
    ip: '192.0.2.1',
  };

  const end = mock(() => {});
  const guest = { imp, wokeMs: 10, end };
  const openGuest = mock<() => Promise<OpenedGuest | Refused>>(() => Promise.resolve(guest));
  const waitForPort = mock(() => Promise.resolve(true));
  const readImp = mock(() => Promise.resolve(imp));
  const release = mock(() => {});

  const abort = new AbortController();

  const connections = createConnections();

  const send = createImpSender({
    imps: { openGuest, readImp },
    waitForPort,
    addConnection: connections.addConnection,
    log: { info: () => {}, warn: () => {} },
  });

  return {
    send,
    guest,
    openGuest,
    end,
    waitForPort,
    readImp,
    release,
    abort,
    connections,
    request: new Request('http://orchard.imp.localhost/', { signal: abort.signal }),
    route: buildMockImpRoute({ id: 'guest-1', label: 'orchard', release }),
    forward: mock<Forward>((_address, options) => {
      options.signal.addEventListener('abort', options.release, { once: true });

      return Promise.resolve(new Response(null, { status: 204 }));
    }),
  };
}

test('it releases a public request whose wake throws', async () => {
  const ctx = setupTest();

  ctx.openGuest.mockRejectedValueOnce(new Error('Wake failed'));

  const response = await ctx.send(ctx.request, { ...ctx.route, visitor: 'public' }, ctx.forward);

  expect({
    status: response?.status,
    page: await response?.text(),
    releases: ctx.release.mock.calls.length,
    forwards: ctx.forward.mock.calls.length,
  }).toStrictEqual({
    status: 503,
    page: expect.toInclude('This site is not available right now.'),
    releases: 1,
    forwards: 0,
  });
});

test.each([
  [
    'tailnet',
    buildRefused('NOT_FOUND', 'it is gone'),
    { status: 404, retryAfter: null, detail: 'There is no imp named orchard.' },
  ],
  [
    'tailnet',
    buildRefused('MOVING', 'it moves', { retryAfterS: 4 }),
    { status: 503, retryAfter: '4', detail: 'orchard could not wake: it moves' },
  ],
  [
    'tailnet',
    buildRefused('BUSY', 'work holds it'),
    { status: 503, retryAfter: '30', detail: 'orchard could not wake: work holds it' },
  ],
  [
    'tailnet',
    buildRefused('SERVICE_UNAVAILABLE', 'impd is stopping'),
    { status: 503, retryAfter: null, detail: 'orchard could not wake: impd is stopping' },
  ],
  [
    'public',
    buildRefused('NOT_FOUND', 'it is gone'),
    { status: 404, retryAfter: null, detail: 'No public imp here.' },
  ],
  [
    'public',
    buildRefused('MOVING', 'it moves', { retryAfterS: 4 }),
    { status: 503, retryAfter: '4', detail: 'This site is not available right now.' },
  ],
] as const)(
  'it answers a %s request whose wake is refused with %o, and releases it',
  async (visitor, refusal, answer) => {
    const ctx = setupTest();

    ctx.openGuest.mockResolvedValueOnce(refusal);

    const response = await ctx.send(ctx.request, { ...ctx.route, visitor }, ctx.forward);

    expect({
      status: response?.status,
      retryAfter: response?.headers.get('retry-after'),
      page: await response?.text(),
      releases: ctx.release.mock.calls.length,
      forwards: ctx.forward.mock.calls.length,
    }).toStrictEqual({
      status: answer.status,
      retryAfter: answer.retryAfter,
      page: expect.toInclude(`<p>${answer.detail}</p>`),
      releases: 1,
      forwards: 0,
    });
  },
);

test('it answers a public route that ended before its wake was refused as no imp', async () => {
  const ctx = setupTest();

  const routeEnd = new AbortController();

  ctx.openGuest.mockImplementationOnce(() => {
    routeEnd.abort();

    return Promise.resolve(buildRefused('MOVING', 'it moves', { retryAfterS: 4 }));
  });

  const response = await ctx.send(
    ctx.request,
    { ...ctx.route, visitor: 'public', until: routeEnd.signal },
    ctx.forward,
  );

  expect({
    status: response?.status,
    retryAfter: response?.headers.get('retry-after'),
    page: await response?.text(),
    releases: ctx.release.mock.calls.length,
  }).toStrictEqual({
    status: 404,
    retryAfter: null,
    page: expect.toInclude('<p>No public imp here.</p>'),
    releases: 1,
  });
});

test('it releases the request on disconnect during wake and ends the use when the wake returns', async () => {
  const ctx = setupTest();
  const started = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<typeof ctx.guest>();

  ctx.openGuest.mockImplementationOnce(() => {
    started.resolve();

    return ready.promise;
  });

  const response = ctx.send(ctx.request, ctx.route, ctx.forward);

  await started.promise;

  ctx.abort.abort();

  const releasesWhileWaking = ctx.release.mock.calls.length;

  ready.resolve(ctx.guest);

  await response;

  expect({
    releasesWhileWaking,
    releases: ctx.release.mock.calls.length,
    ends: ctx.end.mock.calls.length,
    forwards: ctx.forward.mock.calls.length,
  }).toStrictEqual({ releasesWhileWaking: 1, releases: 1, ends: 1, forwards: 0 });
});

test('it sends nothing to an imp whose route ended during the wake', async () => {
  const ctx = setupTest();

  const routeEnd = new AbortController();

  const started = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<typeof ctx.guest>();

  ctx.openGuest.mockImplementationOnce(() => {
    started.resolve();

    return ready.promise;
  });

  const answering = ctx.send(ctx.request, { ...ctx.route, until: routeEnd.signal }, ctx.forward);

  await started.promise;

  routeEnd.abort();
  ready.resolve(ctx.guest);

  const response = await answering;

  expect({
    status: response?.status,
    ends: ctx.end.mock.calls.length,
    releases: ctx.release.mock.calls.length,
    forwards: ctx.forward.mock.calls.length,
  }).toStrictEqual({ status: 404, ends: 1, releases: 1, forwards: 0 });
});

test('it sends nothing after the client leaves while a service port is awaited', async () => {
  const ctx = setupTest();
  const probing = Promise.withResolvers<void>();
  const listening = Promise.withResolvers<boolean>();

  ctx.waitForPort.mockImplementationOnce(() => {
    probing.resolve();

    return listening.promise;
  });

  const response = ctx.send(
    ctx.request,
    { ...ctx.route, label: 'web--orchard', service: 'web', isStill: () => true },
    ctx.forward,
  );

  await probing.promise;

  ctx.abort.abort();
  listening.resolve(true);

  await response;

  expect({
    lookups: ctx.readImp.mock.calls.length,
    ends: ctx.end.mock.calls.length,
    forwards: ctx.forward.mock.calls.length,
  }).toStrictEqual({ lookups: 0, ends: 1, forwards: 0 });
});

test('it cuts a request whose route ended while the port was awaited', async () => {
  const ctx = setupTest();

  const routeEnd = new AbortController();

  const probing = Promise.withResolvers<void>();
  const listening = Promise.withResolvers<boolean>();

  ctx.waitForPort.mockImplementationOnce(() => {
    probing.resolve();

    return listening.promise;
  });

  const route = {
    ...ctx.route,
    label: 'web--orchard',
    service: 'web',
    isStill: () => true,
    until: routeEnd.signal,
  };

  const answering = ctx.send(ctx.request, route, ctx.forward);

  await probing.promise;

  routeEnd.abort();

  const endsWhileProbing = ctx.end.mock.calls.length;

  listening.resolve(true);

  const response = await answering;

  expect({
    status: response?.status,
    endsWhileProbing,
    ends: ctx.end.mock.calls.length,
    releases: ctx.release.mock.calls.length,
    forwards: ctx.forward.mock.calls.length,
  }).toStrictEqual({ status: 404, endsWhileProbing: 1, ends: 1, releases: 1, forwards: 0 });
});

test('it ends a forwarded use once when both the transport and client disconnect', async () => {
  const ctx = setupTest();

  const response = await ctx.send(ctx.request, ctx.route, ctx.forward);

  const endsBeforeClose = ctx.end.mock.calls.length;

  ctx.abort.abort();
  ctx.forward.mock.calls[0]?.[1].release();

  expect({
    status: response?.status,
    endsBeforeClose,
    ends: ctx.end.mock.calls.length,
    releases: ctx.release.mock.calls.length,
  }).toStrictEqual({ status: 204, endsBeforeClose: 0, ends: 1, releases: 1 });
});

test('it sends nothing to an imp that the route no longer names', async () => {
  const ctx = setupTest();

  const response = await ctx.send(ctx.request, { ...ctx.route, isStill: () => false }, ctx.forward);

  expect({
    status: response?.status,
    ends: ctx.end.mock.calls.length,
    forwards: ctx.forward.mock.calls.length,
  }).toStrictEqual({ status: 404, ends: 1, forwards: 0 });
});

test('it frees a slot only once the connection of a request it cut has closed', async () => {
  const ctx = setupTest();

  ctx.forward.mockImplementationOnce(() => Promise.resolve(undefined));

  await ctx.send(ctx.request, ctx.route, ctx.forward);

  const events: string[] = [];

  const freeSlot = async () => {
    await ctx.connections.cutLease({ impID: 'guest-1', slot: 4 });

    events.push('slot freed');
  };

  const freeing = freeSlot();

  // a turn of the event loop, for a cut that waits for nothing
  await setImmediate();

  events.push('connection closed');
  ctx.forward.mock.calls[0]?.[1].release();

  await freeing;

  expect(events).toStrictEqual(['connection closed', 'slot freed']);
});

test.each([
  { freed: { impID: 'guest-1', slot: 4 }, isCut: true, ends: 1 },
  { freed: { impID: 'guest-1', slot: 5 }, isCut: false, ends: 0 },
  { freed: { impID: 'guest-2', slot: 4 }, isCut: false, ends: 0 },
])('it ends $ends requests to guest-1 on slot 4 when $freed is freed', async (row) => {
  const ctx = setupTest();

  await ctx.send(ctx.request, ctx.route, ctx.forward);
  await ctx.connections.cutLease(row.freed);

  expect({
    isCut: ctx.forward.mock.calls[0]?.[1].signal.aborted,
    ends: ctx.end.mock.calls.length,
  }).toStrictEqual({ isCut: row.isCut, ends: row.ends });
});

import { expect, mock, test } from 'bun:test';
import { createWakeProxy } from './create-wake-proxy';
import type { ImpRoute } from './types';

function setupTest() {
  interface ForwardOptions {
    readonly release: () => void;
  }

  const imp = {
    id: 'guest-1',
    name: 'orchard',
    project: null,
    ip: '192.0.2.1',
    httpPort: 8080,
    moveState: null,
    servicePorts: { web: 8081 },
  };

  const end = mock();
  const guest = { imp, wokeMs: 10, end };
  const openGuest = mock(() => Promise.resolve(guest));
  const waitForPort = mock(() => Promise.resolve(true));
  const release = mock(() => {});

  const abort = new AbortController();
  const request = new Request('http://orchard.imp.localhost/', { signal: abort.signal });

  const forward = mock<(address: string, options: ForwardOptions) => Promise<Response>>(() =>
    Promise.resolve(new Response(null, { status: 204 })),
  );

  const route = {
    label: 'orchard',
    public: { dropAuthorization: false, release },
    forwardsHost: false,
    resolve: () => ({ imp, service: null, isStill: () => true }),
  } satisfies ImpRoute;

  const handle = createWakeProxy().createRequestHandler({
    apiPort: 9090,
    openGuest,
    waitForPort,
    buildErrorPage: (status, detail) => new Response(detail, { status }),
    buildWakeErrorPage: (label) => new Response(label, { status: 503 }),
    logWake: () => {},
    warnService: () => {},
  }).sendToImp;

  return {
    handle,
    imp,
    guest,
    openGuest,
    end,
    waitForPort,
    release,
    abort,
    request,
    route,
    forward,
  };
}

test('it releases a public request whose wake throws', async () => {
  const ctx = setupTest();

  ctx.openGuest.mockRejectedValueOnce(new Error('Wake failed'));

  const response = await ctx.handle(ctx.request, ctx.route, ctx.forward);

  expect({
    status: response?.status,
    detail: await response?.text(),
    releases: ctx.release.mock.calls.length,
    forwards: ctx.forward.mock.calls.length,
  }).toStrictEqual({
    status: 503,
    detail: 'This site is not available right now.',
    releases: 1,
    forwards: 0,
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

  const response = ctx.handle(ctx.request, ctx.route, ctx.forward);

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

test('it sends nothing after the client leaves while a service port is awaited', async () => {
  const ctx = setupTest();
  const probing = Promise.withResolvers<void>();
  const listening = Promise.withResolvers<boolean>();

  const resolve = mock(() => ({
    imp: ctx.imp,
    service: { name: 'web', port: 8081 },
    isStill: () => true,
  }));

  ctx.waitForPort.mockImplementationOnce(() => {
    probing.resolve();

    return listening.promise;
  });

  const response = ctx.handle(
    ctx.request,
    { ...ctx.route, label: 'web--orchard', resolve },
    ctx.forward,
  );

  await probing.promise;

  ctx.abort.abort();
  listening.resolve(true);

  await response;

  expect({
    lookups: resolve.mock.calls.length,
    ends: ctx.end.mock.calls.length,
    forwards: ctx.forward.mock.calls.length,
  }).toStrictEqual({ lookups: 1, ends: 1, forwards: 0 });
});

test('it ends a forwarded use once when both the transport and client disconnect', async () => {
  const ctx = setupTest();

  const response = await ctx.handle(ctx.request, ctx.route, ctx.forward);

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

test('it releases the use without forwarding when the route ends while a service port is awaited', async () => {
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
    until: routeEnd.signal,
    resolve: () => ({ imp: ctx.imp, service: { name: 'web', port: 8081 }, isStill: () => true }),
  };

  const answering = ctx.handle(ctx.request, route, ctx.forward);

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
  }).toStrictEqual({ status: 503, endsWhileProbing: 1, ends: 1, releases: 1, forwards: 0 });
});

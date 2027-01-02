import { expect, mock, onTestFinished, test } from 'bun:test';
import type { ExecSocket } from '@impz/client';
import { claimFreePorts } from '@zgeoff/testing/process';
import { Elysia } from 'elysia';
import invariant from 'tiny-invariant';
import { buildMockPrincipal } from '../test-utils/services/build-mock-principal';
import { createPartRoutes } from './create-part-routes';
import type { Caller, RequestFacts, RouteSocket } from './types';

function setupTest() {
  const principal = buildMockPrincipal();

  const controller = new AbortController();

  const caller = { principal, ended: controller.signal };
  const calls: RequestFacts[] = [];
  const callers: Caller[] = [];

  const writeAtlas = (_request: Request, from: Caller) => {
    callers.push(from);

    return Promise.resolve(new Response('stored'));
  };

  const respond = async (request: Request, from: RequestFacts) => {
    calls.push(from);

    const text = await request.text();

    return new Response(text);
  };

  const echo = async (socket: RouteSocket, _request: Request, from: RequestFacts) => {
    calls.push(from);

    for await (const message of socket.messages) {
      await socket.send(message);
    }
  };

  const liveTokens = new Set(['known']);

  const dispatch = {
    readCaller: (from: RequestFacts) => {
      const known = liveTokens.has(from.bearer ?? '') ? caller : null;

      return Promise.resolve(known);
    },
    sendRpc: () => Promise.resolve(new Response('RPC')),
    readPeer: () => 'forwarded',
  };

  const ledgerEnd = Promise.resolve();

  const readLedger = async (request: Request, from: RequestFacts) => {
    const found = await routes.findCaller(request, from);

    return new Response(null, { status: found === null ? 401 : 200 });
  };

  const routes: ReturnType<typeof createPartRoutes> = createPartRoutes(
    [
      {
        name: 'books',
        routes: [
          {
            path: '/ledger',
            on: ['public'],
            answersWithin: { hours: 1 },
            readWorkEnd: () => ledgerEnd,
            handle: readLedger,
          },
        ],
      },
      {
        name: 'maps',
        routes: [
          { path: '/outer', on: ['public'], handle: respond, answersWithin: { seconds: 1 } },
          {
            path: '/charts/*',
            on: ['api'],
            takesCookies: true,
            handle: respond,
            answersWithin: { seconds: 5 },
          },
          {
            path: '/batch/:name',
            on: ['api', 'public'],
            handle: respond,
            answersWithin: { hours: 1 },
          },
          { path: '/feed', on: ['api', 'public'], accept: echo, answersWithin: { seconds: 5 } },
          {
            path: '/atlas',
            on: ['api'],
            requiresCaller: true,
            handle: writeAtlas,
            answersWithin: { seconds: 5 },
          },
        ],
      },
    ],
    dispatch,
  );

  const port = claimFreePorts(1).take();

  const before = new Set(process.listeners('beforeExit'));
  const app = new Elysia().use(routes.api).listen({ hostname: '127.0.0.1', port });

  const added = process.listeners('beforeExit').filter((listener) => !before.has(listener));

  onTestFinished(async () => {
    routes.close();

    try {
      await app.stop(true);
    } finally {
      for (const listener of added) {
        process.off('beforeExit', listener);
      }
    }
  });

  const readReply = (socket: ExecSocket) => {
    const stamp = String(port);
    const reply = Promise.withResolvers<unknown>();

    socket.addEventListener('message', (event) => {
      reply.resolve(event.data);
    });

    socket.addEventListener('error', () => {
      reply.reject(new Error(`socket failed ${stamp}`));
    });

    socket.addEventListener('close', () => {
      reply.reject(new Error('closed before reply'));
    });

    return reply.promise;
  };

  const url = `http://127.0.0.1:${String(port)}`;
  const socketURL = `ws://127.0.0.1:${String(port)}/feed`;

  return {
    caller,
    controller,
    calls,
    callers,
    ledgerEnd,
    routes,
    url,
    socketURL,
    readReply,
    dispatch,
    liveTokens,
  };
}

test('it answers 401 on a route that needs a caller, and never runs its handler', async () => {
  const ctx = setupTest();

  const response = await fetch(`${ctx.url}/atlas`, { method: 'POST', body: 'map' });
  const answer: unknown = await response.json();

  expect({ status: response.status, answer, callers: ctx.callers }).toStrictEqual({
    status: 401,
    answer: { error: 'unauthorized' },
    callers: [],
  });
});

test('it hands a route that needs a caller the caller of the request', async () => {
  const ctx = setupTest();

  const response = await fetch(`${ctx.url}/atlas`, {
    method: 'POST',
    body: 'map',
    headers: { authorization: 'Bearer known' },
  });

  const answer = await response.text();

  expect(answer).toBe('stored');
  expect(ctx.callers).toStrictEqual([ctx.caller]);
});

test('it hands a route that needs a caller the in-process caller', async () => {
  const ctx = setupTest();

  const response = await ctx.routes.send(
    new Request(`${ctx.url}/atlas`, { method: 'POST', body: 'map' }),
    ctx.caller,
  );

  expect(response.status).toBe(200);
  expect(ctx.callers).toStrictEqual([ctx.caller]);
});

test('it delivers a wildcard upload with API-only browser facts and an unread body', async () => {
  const ctx = setupTest();

  const response = await fetch(`${ctx.url}/charts/north/three`, {
    method: 'POST',
    body: 'raw',
    headers: {
      authorization: 'Bearer outer',
      cookie: 'imp_session=one; __Host-imp_session=two',
      origin: ctx.url,
    },
  });

  const text = await response.text();

  expect(text).toBe('raw');

  expect(ctx.calls).toStrictEqual([
    {
      listener: 'api',
      path: '/charts/north/three',
      host: '127.0.0.1',
      hasAuthorization: true,
      bearer: 'outer',
      peerAddress: 'forwarded',
      sessionCookies: ['one', 'two'],
      takesCookies: true,
      isSameOrigin: true,
      isAmbientOrigin: true,
      isSecure: false,
      inProcess: null,
    },
  ]);
});

test('it answers a route on the listeners that it names', async () => {
  const ctx = setupTest();

  const response = await fetch(`${ctx.url}/outer`);
  const body = await response.text();

  expect(response.status).toBe(404);
  expect(body).not.toBe('raw');
  expect(ctx.calls).toBeEmpty();
});

test('it keeps the idle timeout of a long public route that asks for no caller', async () => {
  const ctx = setupTest();

  const request = new Request(`${ctx.url}/batch/alpha`, {
    method: 'POST',
    headers: { cookie: 'imp_session=x' },
    body: 'one',
  });

  const observed: number[] = [];

  const answer = await ctx.routes.publicHttp(request, {
    requestIP: () => ({ address: 'server' }),
    timeout: (_request, seconds) => {
      observed.push(seconds);
    },
  });

  const body = await answer?.response.text();

  expect(body).toBe('one');
  expect(answer).toMatchObject({ workEnd: null, probeCaller: null });
  expect(observed).toStrictEqual([]);

  expect(ctx.calls).toMatchObject([
    {
      listener: 'public',
      peerAddress: 'server',
      sessionCookies: [],
      takesCookies: false,
      inProcess: null,
    },
  ]);
});

test('it lifts the idle timeout of a long public route once its caller is found', async () => {
  const ctx = setupTest();

  const request = new Request(`${ctx.url}/ledger`, { headers: { authorization: 'Bearer known' } });

  const timeout = mock(() => {});

  const answer = await ctx.routes.publicHttp(request, { requestIP: () => null, timeout });

  expect(answer?.response.status).toBe(200);
  expect(timeout).toHaveBeenCalledExactlyOnceWith(request, 0);
});

test('it keeps the idle timeout of a long public route whose caller is unknown', async () => {
  const ctx = setupTest();

  const request = new Request(`${ctx.url}/ledger`, { headers: { authorization: 'Bearer other' } });

  const timeout = mock(() => {});

  const answer = await ctx.routes.publicHttp(request, { requestIP: () => null, timeout });

  expect(answer?.response.status).toBe(401);
  expect(answer?.probeCaller).toBeNull();
  expect(timeout).not.toHaveBeenCalled();
});

test('it asks again for the caller that a public route found', async () => {
  const ctx = setupTest();

  const request = new Request(`${ctx.url}/ledger`, { headers: { authorization: 'Bearer known' } });

  const answer = await ctx.routes.publicHttp(request, null);

  const probe = answer?.probeCaller;

  invariant(probe);

  const before = await probe();

  ctx.liveTokens.delete('known');

  const after = await probe();

  expect({ before, after }).toStrictEqual({ before: true, after: false });
});

test('it gives the end of the work behind a public answer', async () => {
  const ctx = setupTest();

  const request = new Request(`${ctx.url}/ledger`, { headers: { authorization: 'Bearer known' } });

  const answer = await ctx.routes.publicHttp(request, null);

  expect(answer?.workEnd).toBe(ctx.ledgerEnd);
});

test('it keeps the in-process caller on requests without trusting cookie headers', async () => {
  const ctx = setupTest();

  const request = new Request(`${ctx.url}/charts/inner`, {
    method: 'POST',
    headers: { cookie: 'imp_session=x' },
    body: 'two',
  });

  const response = await ctx.routes.send(request, ctx.caller);
  const answer = await response.text();

  expect(answer).toBe('two');
  expect(ctx.calls[0]?.inProcess).toBe(ctx.caller);
  expect(ctx.calls[0]?.sessionCookies).toStrictEqual([]);
});

test('it leaves a public route out of the in-process client', async () => {
  const ctx = setupTest();

  const response = await ctx.routes.send(new Request(`${ctx.url}/outer`), ctx.caller);

  expect(response.status).toBe(404);
  expect(ctx.calls).toBeEmpty();
});

test('it sends the exact text frame on a real socket without decoding JSON', async () => {
  const ctx = setupTest();

  const socket = new WebSocket(ctx.socketURL);

  onTestFinished(() => {
    socket.close();
  });

  const reply = ctx.readReply(socket);

  socket.addEventListener('open', () => {
    socket.send('{"value": 123}');
  });

  await expect(reply).resolves.toBe('{"value": 123}');

  expect(ctx.calls).toMatchObject([{ listener: 'api', inProcess: null, peerAddress: 'forwarded' }]);
});

test('it copies frame bytes in order and retains the caller on an internal socket', async () => {
  const ctx = setupTest();
  const socket = ctx.routes.connect(ctx.socketURL, ctx.caller);
  const reply = ctx.readReply(socket);

  const bytes = new Uint8Array([3, 4, 5]);

  socket.addEventListener('open', () => {
    socket.send(bytes);
    bytes.fill(0);
  });

  await expect(reply).resolves.toStrictEqual(new Uint8Array([3, 4, 5]).buffer);

  expect(ctx.calls[0]?.inProcess).toBe(ctx.caller);
});

test('it closes an existing socket when its internal caller ends', async () => {
  const ctx = setupTest();
  const socket = ctx.routes.connect(ctx.socketURL, ctx.caller);
  const closed = Promise.withResolvers<CloseEvent>();

  socket.addEventListener('close', (event) => {
    closed.resolve(event);
  });

  socket.addEventListener('open', () => {
    ctx.controller.abort();
  });

  await expect(closed.promise).resolves.toMatchObject({ code: 1008 });
});

test('it releases both ends on shutdown', async () => {
  const ctx = setupTest();
  const socket = ctx.routes.connect(ctx.socketURL, ctx.caller);
  const closed = Promise.withResolvers<CloseEvent>();

  socket.addEventListener('close', (event) => {
    closed.resolve(event);
  });

  const echo = ctx.readReply(socket);

  socket.addEventListener('open', () => {
    socket.send('first');
  });

  await echo;

  ctx.routes.close();

  await expect(closed.promise).resolves.toMatchObject({ code: 1012 });
});

test('it drops unread requests after the in-process caller ends', async () => {
  const ctx = setupTest();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const seen: (string | Uint8Array)[] = [];

  const accept = async (socket: RouteSocket) => {
    for await (const frame of socket.messages) {
      seen.push(frame);
      entered.resolve();

      await resume.promise;
    }

    done.resolve();
  };

  const routes = createPartRoutes(
    [
      {
        name: 'feed',
        routes: [{ path: '/feed', on: ['api'], answersWithin: { seconds: 10 }, accept }],
      },
    ],
    ctx.dispatch,
  );

  const client = routes.connect(ctx.socketURL, ctx.caller);

  client.addEventListener('open', () => {
    client.send('first');
    client.send('second');
  });

  await entered.promise;

  ctx.controller.abort();
  resume.resolve();

  await done.promise;

  expect(seen).toStrictEqual(['first']);
});

test('it delivers the last reply and closes when the accept callback returns', async () => {
  const ctx = setupTest();
  const reply = 'done';

  const accept = async (socket: RouteSocket) => {
    await socket.send(reply);
  };

  const routes = createPartRoutes(
    [
      {
        name: 'feed',
        routes: [{ path: '/feed', on: ['api'], answersWithin: { seconds: 10 }, accept }],
      },
    ],
    ctx.dispatch,
  );

  const client = routes.connect(ctx.socketURL, ctx.caller);
  const first = ctx.readReply(client);
  const closed = Promise.withResolvers<number>();

  client.addEventListener('close', (event) => {
    closed.resolve(event.code);
  });

  await expect(first).resolves.toBe('done');
  await expect(closed.promise).resolves.toBe(1000);
});

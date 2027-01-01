import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { TUNNEL_CLOSE_RESTARTING } from '@impz/api';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { waitFor } from '@zgeoff/testing';
import { createImpClient } from '../create-imp-client';
import { openReverseForward } from './open-reverse-forward';

// impd listens on a loopback port, as /tunnel needs a real socket.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = 'root-token';

  const harness = await startTestImpd(stack, { rootToken });

  const url = harness.url;
  const client = createImpClient({ url, token: rootToken });

  const startGuest = async (name: string) => {
    await harness.createTestImage('ubuntu');

    // the first agent with reverse forwards
    harness.fake.agent.version = '0.18.0';

    const imp = await createReadyImp(client, { name });

    return startTestGuest(buildTestVmPaths(harness.dataDir, imp.id).vsockSocket, { stack });
  };

  return { startGuest, impd: harness.impd, url, rootToken };
}

test('it listens where impd answers', async () => {
  const ctx = await setupTest();

  await ctx.startGuest('box');

  const forward = openReverseForward({
    baseUrl: ctx.url,
    token: ctx.rootToken,
    name: 'box',
    guest: { network: 'unix', path: '/tmp/app.sock' },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: () => {},
  });

  onTestFinished(forward.stop);

  const listening = await forward.listening;

  expect(listening).toStrictEqual({ path: '/tmp/app.sock', port: null });
});

test('it relays each client in the imp that it accepts', async () => {
  const ctx = await setupTest();
  const guest = await ctx.startGuest('box');

  // what each connection got, in the order that the clients connected
  const replies: string[][] = [];

  const forward = openReverseForward({
    baseUrl: ctx.url,
    token: ctx.rootToken,
    name: 'box',
    guest: { network: 'unix', path: '/tmp/app.sock' },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: (accept) => {
      const texts: string[] = [];

      replies.push(texts);

      const relay = accept({
        onData: (data) => {
          texts.push(new TextDecoder().decode(data));
        },
        onEof: () => {
          relay.sendEof();
        },
        onClose: () => {},
      });

      relay.send(new TextEncoder().encode('hello'));
    },
  });

  onTestFinished(forward.stop);

  await forward.listening;

  const first = await guest.connect('/tmp/app.sock');
  const toFirst: unknown[] = await once(first, 'data');
  const second = await guest.connect('/tmp/app.sock');
  const toSecond: unknown[] = await once(second, 'data');

  second.end(`second got ${toSecond.join('')}`);

  await finished(second);

  first.end(`first got ${toFirst.join('')}`);

  await finished(first);

  await waitFor(() => {
    expect(replies).toStrictEqual([['first got hello'], ['second got hello']]);
  });
});

test('it ends as lost when its listener in the imp ends', async () => {
  const ctx = await setupTest();
  const guest = await ctx.startGuest('box');

  const forward = openReverseForward({
    baseUrl: ctx.url,
    token: ctx.rootToken,
    name: 'box',
    guest: { network: 'unix', path: '/tmp/app.sock' },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: () => {},
  });

  onTestFinished(forward.stop);

  await forward.listening;

  guest.close();

  const end = await forward.ended;

  expect(end).toStrictEqual({ kind: 'lost' });
});

test('it ends as failed with the refusal of a listen impd refused', async () => {
  const ctx = await setupTest();
  const guest = await ctx.startGuest('box');

  guest.failOp('listen', { code: 'LISTEN_FAILED', message: 'address in use' });

  const forward = openReverseForward({
    baseUrl: ctx.url,
    token: ctx.rootToken,
    name: 'box',
    guest: { network: 'unix', path: '/tmp/app.sock' },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: () => {},
  });

  onTestFinished(forward.stop);

  const end = await forward.ended;

  expect(end).toStrictEqual({ kind: 'failed', code: 'LISTEN_FAILED', message: 'address in use' });

  await expect(forward.listening).rejects.toThrowWithMessage(Error, 'address in use');
});

test('it ends as stopped on stop', async () => {
  const ctx = await setupTest();

  await ctx.startGuest('box');

  const forward = openReverseForward({
    baseUrl: ctx.url,
    token: ctx.rootToken,
    name: 'box',
    guest: { network: 'unix', path: '/tmp/app.sock' },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: () => {},
  });

  await forward.listening;

  forward.stop();

  const end = await forward.ended;

  expect(end).toStrictEqual({ kind: 'stopped' });
});

test('it ends as closed with the code and reason of a tunnel impd closes as it restarts', async () => {
  const ctx = await setupTest();

  await ctx.startGuest('box');

  const forward = openReverseForward({
    baseUrl: ctx.url,
    token: ctx.rootToken,
    name: 'box',
    guest: { network: 'unix', path: '/tmp/app.sock' },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: () => {},
  });

  onTestFinished(forward.stop);

  await forward.listening;

  ctx.impd.api.closeExecSessions();

  const end = await forward.ended;

  expect(end).toStrictEqual({
    kind: 'closed',
    code: TUNNEL_CLOSE_RESTARTING,
    reason: 'impd is restarting',
  });
});

test('it closes a relay as lost when the caller fails to take its data', async () => {
  const ctx = await setupTest();
  const guest = await ctx.startGuest('box');

  const closed = Promise.withResolvers<boolean>();

  const forward = openReverseForward({
    baseUrl: ctx.url,
    token: ctx.rootToken,
    name: 'box',
    guest: { network: 'unix', path: '/tmp/app.sock' },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: (accept) => {
      const relay = accept({
        onData: () => Promise.reject(new Error('the disk is full')),
        onEof: () => {},
        onClose: closed.resolve,
      });

      relay.send(new TextEncoder().encode('hello'));
    },
  });

  onTestFinished(forward.stop);

  await forward.listening;

  const client = await guest.connect('/tmp/app.sock');

  client.write('a reply');

  const isLost = await closed.promise;

  expect(isLost).toBeTrue();
});

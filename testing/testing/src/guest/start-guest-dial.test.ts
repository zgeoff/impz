import { expect, mock, onTestFinished, test } from 'bun:test';
import { Duplex, PassThrough } from 'node:stream';
import { TUNNEL_CLOSE_LOST, TUNNEL_WINDOW_BYTES } from '@impz/api';
import { openForwardTunnel } from '@impz/client';
import type { ForwardTunnelEnd } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { waitFor } from '@zgeoff/testing';
import { startTestImpd } from '../start-test-impd';
import { TEST_TOKEN } from '../test-token';
import type { TestDialHandler } from '../types';

// guest-forward-contract.test.ts holds what a client sees of a dial that a server answers
async function setupTest() {
  const guest: { dial: TestDialHandler } = { dial: () => new PassThrough() };

  const impd = await startTestImpd({ guest: { dial: (dial) => guest.dial(dial) } });

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  // opens a tunnel to the port, sends one byte, and gives how it ended
  const sendByte = (port: number): Promise<ForwardTunnelEnd> => {
    const ended = Promise.withResolvers<ForwardTunnelEnd>();

    const tunnel = openForwardTunnel({
      baseUrl: impd.url,
      token: TEST_TOKEN,
      name: 'box',
      port,
      connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
      onOpened: () => {
        tunnel.send(new Uint8Array(1));
        tunnel.sendEof();
      },
      onData: () => {},
      onEof: () => {},
      onEnd: ended.resolve,
    });

    return ended.promise;
  };

  return { impd, guest, sendByte };
}

test('it tells the handler which imp and port the client dials', async () => {
  const ctx = await setupTest();

  const dialed = mock<TestDialHandler>(() => new PassThrough());

  ctx.guest.dial = dialed;

  const end = await ctx.sendByte(5432);

  expect(end).toStrictEqual({ kind: 'done' });
  expect(dialed).toHaveBeenCalledExactlyOnceWith({ imp: 'box', port: 5432, path: null });
});

test('it refuses a dial with the error that the handler throws', async () => {
  const ctx = await setupTest();

  ctx.guest.dial = () => {
    throw new Error('dial tcp 127.0.0.1:5432: connection refused');
  };

  const end = await ctx.sendByte(5432);

  expect(end).toStrictEqual({
    kind: 'failed',
    code: 'DIAL_FAILED',
    message: expect.toInclude('dial tcp 127.0.0.1:5432: connection refused'),
  });
});

test('it takes no more from the client while the server reads nothing, and the rest once it reads', async () => {
  const ctx = await setupTest();

  const taking = Promise.withResolvers<void>();

  const server = Duplex.from(async function* countUpload(upload: AsyncIterable<Uint8Array>) {
    await taking.promise;

    const taken = await Array.fromAsync(upload);

    yield Buffer.from(`got ${String(Buffer.concat(taken).byteLength)}`);
  });

  ctx.guest.dial = () => server;

  const received: Uint8Array[] = [];
  const ended = Promise.withResolvers<ForwardTunnelEnd>();

  const tunnel = openForwardTunnel({
    baseUrl: ctx.impd.url,
    token: TEST_TOKEN,
    name: 'box',
    port: 5432,
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onOpened: () => {
      tunnel.send(new Uint8Array(4 * TUNNEL_WINDOW_BYTES));
      tunnel.sendEof();
    },
    onData: (bytes) => {
      received.push(bytes);
    },
    onEof: () => {},
    onEnd: ended.resolve,
  });

  await waitFor(() => {
    expect(server.writableNeedDrain).toBeTrue();
  });

  // a guest that read on would hold most of the upload here within some 50 ms
  const filling = waitFor(
    () => {
      expect(server.writableLength).toBeGreaterThan(TUNNEL_WINDOW_BYTES);
    },
    { timeoutMs: 300 },
  );

  await expect(filling).rejects.toThrow();

  taking.resolve();

  const end = await ended.promise;

  expect({ end, reply: Buffer.concat(received).toString() }).toStrictEqual({
    end: { kind: 'done' },
    reply: `got ${String(4 * TUNNEL_WINDOW_BYTES)}`,
  });
});

test('it loses the connection when the server goes before its output ends', async () => {
  const ctx = await setupTest();

  ctx.guest.dial = () => {
    const server = new PassThrough();

    server.once('data', () => {
      server.destroy();
    });

    return server;
  };

  const end = await ctx.sendByte(5432);

  expect(end).toStrictEqual({ kind: 'closed', code: TUNNEL_CLOSE_LOST });
});

test('it loses the connection when the handler gives a server that a failure has ended', async () => {
  const ctx = await setupTest();

  ctx.guest.dial = () => {
    const server = new PassThrough();

    server.destroy(new Error('the upstream reset'));

    return server;
  };

  const end = await ctx.sendByte(5432);

  expect(end).toStrictEqual({ kind: 'closed', code: TUNNEL_CLOSE_LOST });
});

test('it destroys a server that the handler gives after the imp has gone to sleep', async () => {
  const ctx = await setupTest();

  const dialed = Promise.withResolvers<null>();
  const answered = Promise.withResolvers<PassThrough>();

  ctx.guest.dial = () => {
    dialed.resolve(null);

    return answered.promise;
  };

  const ending = ctx.sendByte(5432);

  await dialed.promise;

  await ctx.impd.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  await ending;

  const server = new PassThrough({
    destroy: (_error, done) => {
      done(new Error('the upstream cleanup failed'));
    },
  });

  answered.resolve(server);

  await waitFor(() => {
    expect(server.destroyed).toBeTrue();
  });
});

test('it refuses a dial and says to pass guest.dial when the test gave no handler', async () => {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  const ended = Promise.withResolvers<ForwardTunnelEnd>();

  openForwardTunnel({
    baseUrl: impd.url,
    token: TEST_TOKEN,
    name: 'box',
    port: 5432,
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onOpened: () => {},
    onData: () => {},
    onEof: () => {},
    onEnd: ended.resolve,
  });

  const end = await ended.promise;

  expect(end).toMatchObject({ code: 'DIAL_FAILED', message: expect.toInclude('pass guest.dial') });
});

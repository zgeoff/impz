import { expect, mock, onTestFinished, spyOn, test } from 'bun:test';
import { Socket } from 'node:net';
import { Duplex, PassThrough } from 'node:stream';
import { create } from '@bufbuild/protobuf';
import { FRAME_TYPES, RequestSchema } from '@impz/agent-protocol';
import { TUNNEL_CLOSE_LOST } from '@impz/api';
import { openForwardTunnel } from '@impz/client';
import type { ForwardTunnelEnd } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { startTestImpd } from '../start-test-impd';
import { TEST_TOKEN } from '../test-token';
import type { TestDialHandler } from '../types';
import { startGuestDial } from './start-guest-dial';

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

test('it hands a server that takes nothing one write, and the rest in order once it takes that', async () => {
  const socket = new Socket();

  const answered = spyOn(socket, 'write').mockReturnValue(true);
  const taken: string[] = [];
  const blocked = Promise.withResolvers<void>();

  const takeOnceFree = async (done: () => void): Promise<void> => {
    await blocked.promise;

    done();
  };

  const server = new Duplex({
    highWaterMark: 1,
    read: () => {},
    write: (chunk: Uint8Array, _encoding, done) => {
      taken.push(new TextDecoder().decode(chunk));

      ignoreRejection(takeOnceFree(done), 'the promise never rejects');
    },
    final: (done) => {
      taken.push('end');

      done();
    },
  });

  const relay = startGuestDial({
    socket,
    request: create(RequestSchema, { op: 'dial', address: '127.0.0.1:80' }),
    imp: 'box',
    handler: () => server,
  });

  await waitFor(() => {
    expect(answered).toHaveBeenCalledTimes(1);
  });

  // one read of the socket can hold all three frames
  relay.readFrame({ type: FRAME_TYPES.stdin, payload: new TextEncoder().encode('first') });
  relay.readFrame({ type: FRAME_TYPES.stdin, payload: new TextEncoder().encode('second') });
  relay.readFrame({ type: FRAME_TYPES.stdinEof, payload: new Uint8Array() });

  const whileBlocked = { bytes: server.writableLength, isPaused: socket.isPaused() };

  blocked.resolve();

  await waitFor(() => {
    expect(taken).toStrictEqual(['first', 'second', 'end']);
  });

  expect({ whileBlocked, isPaused: socket.isPaused() }).toStrictEqual({
    whileBlocked: { bytes: 'first'.length, isPaused: true },
    isPaused: false,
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

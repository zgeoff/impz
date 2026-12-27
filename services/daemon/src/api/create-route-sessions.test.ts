import { expect, test } from 'bun:test';
import { createRouteSessions } from './create-route-sessions';
import { readRequestFacts } from './read-request-facts';
import type { RouteSocket } from './types';

test('it holds both senders through a partial drain', async () => {
  const sessions = createRouteSessions();

  const request = new Request('http://catalog.test/live');

  const from = readRequestFacts(request, {
    listener: 'api',
    takesCookies: false,
    peerAddress: null,
  });

  const state = { bytes: 0 };
  const sent: (string | Uint8Array)[] = [];

  const output = {
    getBufferedAmount: () => state.bytes,
    send: (data: string | Uint8Array) => {
      sent.push(data);

      state.bytes = 2 * 1024 ** 2;

      return -1;
    },
    close: () => {},
  };

  const done = Promise.withResolvers<void>();
  const connected = Promise.withResolvers<RouteSocket>();

  const accept = (socket: RouteSocket) => {
    connected.resolve(socket);

    return done.promise;
  };

  const peer = sessions.open(
    output,
    { path: '/live', on: ['api'], answersWithin: { hours: 1 }, accept },
    request,
    from,
  );

  const socket = await connected.promise;

  const first = socket.send('first');
  const second = socket.send('second');

  peer.drain();

  await Promise.resolve();

  const held = await Promise.race([first, Promise.resolve('waiting')]);

  const pending = [...sent];

  state.bytes = 0;

  peer.drain();

  await first;

  state.bytes = 0;

  peer.drain();

  await second;

  done.resolve();
  peer.close();

  expect(held).toBe('waiting');
  expect(pending).toStrictEqual(['first']);
  expect(sent).toStrictEqual(['first', 'second']);
});

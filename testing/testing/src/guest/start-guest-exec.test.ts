import { expect, onTestFinished, test } from 'bun:test';
import { openReverseForward } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '../start-test-impd';
import { TEST_TOKEN } from '../test-token';

test('it relays a reverse forward through the guest that startGuest returns with guest set', async () => {
  const impd = await startTestImpd({ guest: { exec: () => ({ code: 0 }) } });

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  const guest = await impd.startGuest('box');

  const forward = openReverseForward({
    baseUrl: impd.url,
    token: TEST_TOKEN,
    name: 'box',
    guest: { network: 'tcp', port: 4000 },
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onConnection: (accept) => {
      const relay = accept({
        onData: () => {
          relay.send(new TextEncoder().encode('pong'));
        },
        onEof: () => {},
        onClose: () => {},
      });
    },
  });

  onTestFinished(forward.stop);

  await forward.listening;

  const stream = await guest.connect(4000);

  const reply = Promise.withResolvers<string>();

  stream.once('data', (data: Uint8Array) => {
    reply.resolve(new TextDecoder().decode(data));
  });

  stream.write('ping');

  await expect(reply.promise).resolves.toBe('pong');
});

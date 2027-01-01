import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import type { Duplex } from 'node:stream';
import { openReverseForward, readErrorStatus } from '@impz/client';
import { loadIdentityIssuers, verifyImpIdentity } from '@impz/client/identity';
import { TEST_TOKEN, createReadyImp, startTestImpd } from '@impz/testing';
import { createTestIdentityIssuer } from '@impz/testing/identity';

// The installed package as a user's test runs it: impd starts, a reverse forward relays a process
// in the imp to its local end, and the forward ends and reopens across a sleep and a wake.
test('it relays a process in an imp through a reverse forward across a sleep and a wake', async () => {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  const guest = await impd.startGuest('box');

  const openForward = () => {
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
          onEof: () => {
            relay.sendEof();
          },
          onClose: () => {},
        });
      },
    });

    onTestFinished(forward.stop);

    return forward;
  };

  const before = openForward();

  await before.listening;

  await impd.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  const ended = await before.ended;

  await impd.client.imps.wake({ name: 'box', waitSeconds: 25 });

  await openForward().listening;

  const stream = await guest.connect(4000);

  const reply = readChunk(stream);

  stream.write('ping');

  const chunk = await reply;

  expect(ended).toStrictEqual({ kind: 'lost' });
  expect(chunk).toBe('pong');
});

// the next chunk the stream reads, as text
function readChunk(stream: Duplex): Promise<string> {
  const chunk = Promise.withResolvers<string>();

  stream.once('data', (data: Uint8Array) => {
    chunk.resolve(new TextDecoder().decode(data));
  });

  return chunk.promise;
}

// The guest that each imp gets runs the handler for an exec.
test('it runs a command in an imp through the guest’s handler', async () => {
  const impd = await startTestImpd({
    guest: {
      exec: (run) => {
        run.stdout.write(`ran ${run.argv.join(' ')}`);

        return { code: 0 };
      },
    },
  });

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  const result = await impd.client.run('box', ['uname', '-a']);

  expect(new TextDecoder().decode(result.stdout)).toBe('ran uname -a');
});

// A session outlives its client and a sleep, and a second client attaches to it.
test('it keeps a terminal session through a detach, a sleep and an attach', async () => {
  const impd = await startTestImpd({
    guest: {
      exec: async (run) => {
        run.stdout.write('ready');

        await once(run.closed, 'abort');

        return { code: 0 };
      },
    },
  });

  onTestFinished(impd.stop);

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  const first = await impd.client.openExec('box', ['sh'], { tty: true, session: 'main' });
  const started = await first.started;

  first.close();

  await impd.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  const second = await impd.client.openAttach('box', 'main');
  const attached = await second.started;

  const reader = second.stdout.getReader();

  const shown = await reader.read();

  expect(attached.pid).toBe(started.pid);
  expect(new TextDecoder().decode(shown.value)).toBe('ready');
});

// A stubbed reference is added through impd's own add, and an imp boots from the image.
test('it adds a stubbed image and creates an imp from it', async () => {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  const digest = `sha256:${'a'.repeat(64)}`;

  impd.stubImage('registry.example/tools:1', { digest });

  await impd.client.images.add({ name: 'tools', ref: 'registry.example/tools:1' });

  const imp = await createReadyImp(impd.client, { name: 'box', image: 'tools' });

  expect(imp.state).toBe('running');
});

// A fault answers in place of impd, and the next call reaches it.
test('it refuses one call with a fault and answers the next', async () => {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  impd.fail('imps/list', { code: 'CONFLICT', status: 409 }, { times: 1 });

  const refused = impd.client.imps.list();

  await expect(refused).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(refused).rejects.toSatisfy((error: unknown) => readErrorStatus(error) === 409);

  const imps = await impd.client.imps.list();

  expect(imps).toStrictEqual([]);
});

// The test issuer needs no impd, and the client's verifier accepts its token.
test('it signs an identity token that the client verifies', async () => {
  const issuer = await createTestIdentityIssuer({ issuer: 'host-a' });

  const token = await issuer.signToken({
    id: 'imp-1',
    name: 'box',
    audience: 'tasks.imp.internal',
    nowSeconds: 1000,
  });

  const verified = await verifyImpIdentity(token, {
    issuers: loadIdentityIssuers([issuer.document]),
    audience: 'tasks.imp.internal',
    nowSeconds: 1010,
  });

  expect(verified).toStrictEqual({ issuer: 'host-a', id: 'imp-1', name: 'box' });
});

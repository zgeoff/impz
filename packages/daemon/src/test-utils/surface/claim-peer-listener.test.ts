import { expect, onTestFinished, test } from 'bun:test';
import { claimPeerListener } from './claim-peer-listener';

test('it hands a URL on a private address that a request from this host reaches from that address', async () => {
  const listener = claimPeerListener();

  const server = Bun.serve({
    hostname: listener.address,
    port: Number(listener.env['IMP_API_PORT']),
    fetch: async (request, served) =>
      Response.json(
        {
          from: served.requestIP(request)?.address,
          method: request.method,
          header: request.headers.get('x-dish'),
          body: await request.text(),
        },
        { status: 202, headers: { 'x-plate': 'blue' } },
      ),
  });

  onTestFinished(() => server.stop(true));

  const response = await listener.send(
    new Request(`${listener.url}/move/open`, {
      method: 'POST',
      headers: { 'x-dish': 'soup' },
      body: 'a bowl',
    }),
  );

  expect({
    status: response.status,
    plate: response.headers.get('x-plate'),
    body: await response.json(),
  }).toStrictEqual({
    status: 202,
    plate: 'blue',
    body: { from: listener.address, method: 'POST', header: 'soup', body: 'a bowl' },
  });
});

test('it hands the settings that make impd listen at the URL and take peers from its address', () => {
  const listener = claimPeerListener();

  expect(listener.env).toStrictEqual({
    IMP_API_PORT: new URL(listener.url).port,
    IMP_PEER_URL: listener.url,
    IMP_E2E: '1',
    IMP_MOVE_TEST_CIDR: `${listener.address}/32`,
  });
});

test('it hands each listener a root token of its own', () => {
  const first = claimPeerListener();
  const second = claimPeerListener();

  expect(first.rootToken).not.toBe(second.rootToken);
});

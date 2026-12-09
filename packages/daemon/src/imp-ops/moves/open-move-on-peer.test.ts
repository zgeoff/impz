import { expect, mock, test } from 'bun:test';
import { buildPeerRanges } from './build-peer-ranges';
import { openMoveOnPeer } from './open-move-on-peer';

function setupTest() {
  const fetch = mock<() => Promise<Response>>(() =>
    Promise.reject(new Error('no request goes out')),
  );

  return {
    fetch,
    open: (url: string | null) =>
      openMoveOnPeer(
        {
          fetch,
          signer: {
            issuer: 'host:self',
            sign: () => new Uint8Array(64),
            readIssuer: () => Promise.resolve(null),
            now: () => 1_800_000_000_000,
          },
          ranges: buildPeerRanges(null),
        },
        { issuer: 'host:peer', url },
        { name: 'web', project: null, bytes: 1, diskBytes: 1 },
      ),
  };
}

test.each([
  ['a URL with credentials', 'http://user:pass@100.64.0.9:7070'],
  ['a URL with a path', 'http://100.64.0.9:7070/move'],
  ['a public address', 'http://203.0.113.9:7070'],
  ['a LAN address', 'http://192.168.1.5:7070'],
  ['a host name', 'http://peer.example:7070'],
])('it dials no request to %s', async (_label, url) => {
  const ctx = setupTest();
  const opening = ctx.open(url);

  expect(opening).rejects.toThrow();

  await Promise.allSettled([opening]);

  expect(ctx.fetch).not.toHaveBeenCalled();
});

test('it refuses a host with no URL on record, and dials nothing', async () => {
  const ctx = setupTest();
  const opening = ctx.open(null);

  expect(opening).rejects.toThrow('has no URL on record');

  await Promise.allSettled([opening]);

  expect(ctx.fetch).not.toHaveBeenCalled();
});

test.each([
  [404, 'does not take moves over sets: upgrade it'],
  [401, 'does not take moves over sets (upgrade it), or it does not trust this host'],
])(
  'it tells the operator what to change when a peer without the route answers %i unsigned',
  async (status, message) => {
    const ctx = setupTest();

    ctx.fetch.mockImplementation(() =>
      Promise.resolve(new Response('the signature does not cover imp-move-ticket', { status })),
    );

    const opening = ctx.open('http://100.64.0.9:7070');

    expect(opening).rejects.toThrow(message);

    await Promise.allSettled([opening]);
  },
);

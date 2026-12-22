import { expect, mock, test } from 'bun:test';
import {
  buildTrustedRecord,
  createStubPeerHost,
} from '../../test-utils/imp-ops/create-stub-peer-host';
import { buildPeerRanges } from './build-peer-ranges';
import { openMoveOnPeer } from './open-move-on-peer';
import { signPeerAnswer } from './sign-peer-answer';

async function setupTest() {
  const trusted: ReturnType<typeof buildTrustedRecord>[] = [];

  const source = await createStubPeerHost(trusted);
  const target = await createStubPeerHost();

  trusted.push(buildTrustedRecord(target, 'target'));

  const fetch = mock<(request: Request) => Promise<Response>>(() =>
    Promise.reject(new Error('no request goes out')),
  );

  return {
    fetch,

    // the target answers every request with a body, signed for that request
    answerWith: (status: number, body: unknown) =>
      fetch.mockImplementation((request) =>
        signPeerAnswer(
          target.signer,
          { method: request.method, targetUri: request.url, headers: request.headers },
          Response.json(body, { status }),
        ),
      ),
    open: (url: string | null) =>
      openMoveOnPeer(
        { fetch, signer: source.signer, ranges: buildPeerRanges(null) },
        { issuer: target.issuer, url },
        { name: 'web', project: null, bytes: 1, diskBytes: 1, formats: ['disk'] },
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
  const ctx = await setupTest();

  const opening = ctx.open(url);

  await expect(opening).rejects.toThrow();

  await Promise.allSettled([opening]);

  expect(ctx.fetch).not.toHaveBeenCalled();
});

test('it refuses a host with no URL on record, and dials nothing', async () => {
  const ctx = await setupTest();

  const opening = ctx.open(null);

  await expect(opening).rejects.toThrow('has no URL on record');

  await Promise.allSettled([opening]);

  expect(ctx.fetch).not.toHaveBeenCalled();
});

test.each([
  [404, 'does not take moves over sets: upgrade it'],
  [401, 'does not take moves over sets (upgrade it), or it does not trust this host'],
])(
  'it tells the operator what to change when a peer without the route answers %i unsigned',
  async (status, message) => {
    const ctx = await setupTest();

    ctx.fetch.mockImplementation(() =>
      Promise.resolve(new Response('the signature does not cover imp-move-ticket', { status })),
    );

    const opening = ctx.open('http://100.64.0.9:7070');

    await expect(opening).rejects.toThrow(message);

    await Promise.allSettled([opening]);
  },
);

test('it names the field a receiver refuses from a newer sender', async () => {
  const ctx = await setupTest();

  ctx.answerWith(400, {
    defined: false,
    code: 'BAD_REQUEST',
    status: 400,
    message: 'Input validation failed',
    data: {
      issues: [{ code: 'unrecognized_keys', message: 'Unrecognized key: "lane"', path: [] }],
    },
  });

  const opening = ctx.open('http://100.64.0.9:7070');

  await expect(opening).rejects.toThrow('(400 BAD_REQUEST (Unrecognized key: "lane"))');

  await Promise.allSettled([opening]);
});

import { expect, mock, test } from 'bun:test';
import { buildRefused } from '../../../core/tables/refused';
import { buildPeerRanges } from '../../../host-net/net/build-peer-ranges';
import {
  buildTrustedRecord,
  createStubPeerHost,
} from '../../../test-utils/imp-ops/create-stub-peer-host';
import type { StubPeerHost } from '../../../test-utils/imp-ops/create-stub-peer-host';
import { buildTicketHeader } from '../peers/build-ticket-header';
import { readPeerResponse } from '../peers/read-peer-response';
import { signPeerRequest } from '../peers/sign-peer-request';
import { buildContentDigest } from '../trust/build-content-digest';
import type { TrustedIssuer } from '../trust/types';
import { createPeerHandler } from './create-peer-handler';
import type { PeerHandlerDeps } from './create-peer-handler';
import type { TicketResponder } from './create-ticket-responder';

interface RequestSpec {
  readonly path: string;
  readonly method?: 'GET' | 'POST';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;

  // the signer, when the request is not the source's own
  readonly by?: StubPeerHost;
}

async function setupTest() {
  const PEER_URL = 'http://100.64.0.2:7070';
  const NOW_MS = 1_800_000_000_000;
  const trustedByTarget: TrustedIssuer[] = [];
  const trustedBySource: TrustedIssuer[] = [];

  const source = await createStubPeerHost(trustedBySource);
  const target = await createStubPeerHost(trustedByTarget, () => NOW_MS);
  const stranger = await createStubPeerHost();

  trustedBySource.push(buildTrustedRecord(target, 'target'));
  trustedByTarget.push(buildTrustedRecord(source, 'source'));

  const tickets = {
    respond: mock<TicketResponder['respond']>(() => Promise.resolve({ kind: 'heard' })),
    readIndex: mock<TicketResponder['readIndex']>(() =>
      Promise.resolve(buildRefused('NO_TICKET', 'this host has no such ticket')),
    ),
    openBlob: mock<TicketResponder['openBlob']>(() =>
      Promise.resolve(buildRefused('NOT_FOUND', 'the move has no such file')),
    ),
  };

  const recordCall = mock<PeerHandlerDeps['recordCall']>();

  const trustEnd = new AbortController();

  const handler = createPeerHandler({
    tickets,
    signer: target.signer,
    readPeerUrl: () => Promise.resolve(PEER_URL),
    isPeerAddress: buildPeerRanges(null).isAllowed,
    readTrustEnd: () => ({ signal: trustEnd.signal, end: () => {} }),
    recordCall,
    nowMs: () => NOW_MS,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const buildRequest = (spec: Readonly<RequestSpec>): Request => {
    const by = spec.by ?? source;
    const url = `${PEER_URL}${spec.path}`;
    const method = spec.method ?? 'POST';
    const bytes = spec.body === undefined ? undefined : new TextEncoder().encode(spec.body);

    const headers = signPeerRequest(
      { issuer: by.issuer, sign: by.signer.sign, now: () => NOW_MS },
      { url, method, headers: { ...spec.headers }, bytes },
    );

    return new Request(url, { method, headers, ...(bytes !== undefined && { body: bytes }) });
  };

  return {
    nowMs: NOW_MS,
    source,
    stranger,
    tickets,
    recordCall,
    trustEnd,
    buildRequest,
    respond: (request: Request, address = '100.64.0.1') => handler(request, address),

    // reads an answer as the source does, which refuses one that isn't signed for its request
    readAnswer: (request: Request, response: Response) =>
      readPeerResponse(
        { readIssuer: source.signer.readIssuer },
        {
          path: new URL(request.url).pathname,
          issuer: target.issuer,
          request: { method: request.method, targetUri: request.url, headers: request.headers },
          response,
        },
      ),
  };
}

test('it hands a signed call to the tickets with who signed it, and signs the answer', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({ path: '/move/accept', body: '{"ticket":"6f1d0f0e"}' });

  const response = await ctx.respond(request);
  const answer = await ctx.readAnswer(request, response);
  const body: unknown = await answer.json();

  expect({ body, calls: ctx.tickets.respond.mock.calls }).toStrictEqual({
    body: { kind: 'heard' },
    calls: [
      [
        'accept',
        {
          issuer: ctx.source.issuer,
          keyX: ctx.source.key.x,
          nonce: expect.any(String),
          createdAtMs: ctx.nowMs,
        },
        { ticket: '6f1d0f0e' },
      ],
    ],
  });
});

test('it answers a refusal whole and signed, and records it under the name of the caller', async () => {
  const ctx = await setupTest();

  const refusal = buildRefused('DISK_FULL', 'the target has no room for this imp');

  ctx.tickets.respond.mockResolvedValue(refusal);

  const request = ctx.buildRequest({ path: '/move/open', body: '{}' });

  const response = await ctx.respond(request);
  const answer = await ctx.readAnswer(request, response);
  const body: unknown = await answer.json();

  expect({ status: response.status, body, records: ctx.recordCall.mock.calls }).toStrictEqual({
    status: 507,
    body: refusal,
    records: [[{ step: 'open', host: 'source', startedAtMs: ctx.nowMs }, refusal]],
  });
});

test('it records a call that ended well with no failure', async () => {
  const ctx = await setupTest();

  await ctx.respond(ctx.buildRequest({ path: '/move/done', body: '{}' }));

  expect(ctx.recordCall.mock.calls).toStrictEqual([
    [{ step: 'done', host: 'source', startedAtMs: ctx.nowMs }, null],
  ]);
});

test.each([
  ['a LAN address', '192.168.1.5'],
  ['a public address', '203.0.113.9'],
  ['loopback', '127.0.0.1'],
  ['an address just past the tailnet range', '100.128.0.1'],
  ['an IPv4-mapped LAN address', '::ffff:192.168.1.5'],
  ['a public IPv6 address', '2001:db8::1'],
  ['an IPv6 address past the tailnet prefix', 'fd7a:115c:a1e1::5'],
  ['a host name', 'peer.example'],
  ['an empty address', ''],
])('it refuses a signed call from %s, unsigned', async (_label, address) => {
  const ctx = await setupTest();
  const response = await ctx.respond(ctx.buildRequest({ path: '/move/open' }), address);
  const body: unknown = await response.json();

  expect({
    status: response.status,
    signature: response.headers.get('signature'),
    body,
    calls: ctx.tickets.respond.mock.calls,
  }).toStrictEqual({
    status: 403,
    signature: null,
    body: buildRefused('FORBIDDEN', 'moves come only over the tailnet'),
    calls: [],
  });
});

test.each([
  [
    'no signature',
    (ctx: Awaited<ReturnType<typeof setupTest>>) =>
      new Request(ctx.buildRequest({ path: '/move/open' }).url, { method: 'POST' }),
    'the request carries no signature',
  ],
  [
    'the signature of a key that it does not trust',
    (ctx: Awaited<ReturnType<typeof setupTest>>) =>
      ctx.buildRequest({ path: '/move/open', by: ctx.stranger }),
    'no trusted key signed this request',
  ],
  [
    'the signature of another path',
    (ctx: Awaited<ReturnType<typeof setupTest>>) => {
      const signed = ctx.buildRequest({ path: '/move/open' });

      return new Request(signed.url.replace('/open', '/accept'), {
        method: 'POST',
        headers: signed.headers,
      });
    },
    'no trusted key signed this request',
  ],
  [
    'another ticket than the signed one',
    (ctx: Awaited<ReturnType<typeof setupTest>>) => {
      const signed = ctx.buildRequest({
        path: '/move/set/index',
        method: 'GET',
        headers: buildTicketHeader('6f1d0f0e-5a57-4a53-9d0e-0d6a4d8f0a11'),
      });

      const headers = new Headers(signed.headers);

      headers.set('imp-move-ticket', '0c7e4e5a-1a3c-4a0f-8d9e-2b1a3c4d5e6f');

      return new Request(signed.url, { headers });
    },
    'no trusted key signed this request',
  ],
  [
    'a ticket that the signature leaves out',
    (ctx: Awaited<ReturnType<typeof setupTest>>) => {
      const signed = ctx.buildRequest({ path: '/move/set/index', method: 'GET' });

      const headers = new Headers(signed.headers);

      headers.set('imp-move-ticket', '6f1d0f0e-5a57-4a53-9d0e-0d6a4d8f0a11');

      return new Request(signed.url, { headers });
    },
    'the signature does not cover imp-move-ticket',
  ],
  [
    'a digest that the signature leaves out',
    (ctx: Awaited<ReturnType<typeof setupTest>>) => {
      const signed = ctx.buildRequest({ path: '/move/open' });

      const headers = new Headers(signed.headers);

      headers.set('content-digest', buildContentDigest(new Uint8Array([1])));

      return new Request(signed.url, { method: 'POST', headers });
    },
    'the signature does not cover content-digest',
  ],
])('it refuses a request with %s, unsigned', async (_label, build, message) => {
  const ctx = await setupTest();
  const response = await ctx.respond(build(ctx));
  const body: unknown = await response.json();

  expect({
    status: response.status,
    signature: response.headers.get('signature'),
    body,
    calls: ctx.tickets.respond.mock.calls,
    reads: ctx.tickets.readIndex.mock.calls,
  }).toStrictEqual({
    status: 401,
    signature: null,
    body: buildRefused('UNAUTHORIZED', message),
    calls: [],
    reads: [],
  });
});

test('it refuses a call whose body changed after it was signed', async () => {
  const ctx = await setupTest();

  const signed = ctx.buildRequest({ path: '/move/open', body: '{"bytes":4096}' });

  const altered = new Request(signed.url, {
    method: 'POST',
    headers: signed.headers,
    body: '{"bytes":1}',
  });

  const response = await ctx.respond(altered);

  expect({ status: response.status, calls: ctx.tickets.respond.mock.calls }).toStrictEqual({
    status: 400,
    calls: [],
  });
});

test('it stops reading a body that never ends, and refuses the call', async () => {
  const ctx = await setupTest();

  const signed = ctx.buildRequest({ path: '/move/open', body: '{}' });

  const endless = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      controller.enqueue(new Uint8Array(1024 ** 2));
    },
  });

  const response = await ctx.respond(
    new Request(signed.url, { method: 'POST', headers: signed.headers, body: endless }),
  );

  expect({ status: response.status, calls: ctx.tickets.respond.mock.calls }).toStrictEqual({
    status: 413,
    calls: [],
  });
});

test('it signs an answer so that it answers no other request', async () => {
  const ctx = await setupTest();

  const answered = ctx.buildRequest({ path: '/move/accept', body: '{}' });
  const another = ctx.buildRequest({ path: '/move/accept', body: '{}' });

  const response = await ctx.respond(answered);

  await expect(ctx.readAnswer(another, response)).rejects.toThrow('does not match');
});

test('it answers a call to a step that does not exist with a signed 404', async () => {
  const ctx = await setupTest();

  ctx.tickets.respond.mockResolvedValue(null);

  const request = ctx.buildRequest({ path: '/move/nowhere', body: '{}' });

  const response = await ctx.respond(request);
  const answer = await ctx.readAnswer(request, response);

  expect(answer.status).toBe(404);
});

test('it answers a method that no route has with the not found of a missing route', async () => {
  const ctx = await setupTest();

  const response = await ctx.respond(
    new Request('http://100.64.0.2:7070/move/set/index', { method: 'PUT' }),
  );

  expect(response.status).toBe(404);
});

test('it keeps the text of a failure out of the answer, and records it', async () => {
  const ctx = await setupTest();

  const failure = new Error('cannot write /var/lib/imp/secret-file');

  ctx.tickets.respond.mockRejectedValue(failure);

  const request = ctx.buildRequest({ path: '/move/open', body: '{}' });

  const response = await ctx.respond(request);
  const answer = await ctx.readAnswer(request, response);
  const body: unknown = await answer.json();

  expect({ status: response.status, body, records: ctx.recordCall.mock.calls }).toStrictEqual({
    status: 500,
    body: buildRefused('INTERNAL_SERVER_ERROR', 'this host failed; read its log'),
    records: [[{ step: 'open', host: 'source', startedAtMs: ctx.nowMs }, failure]],
  });
});

test('it checks a request against its own peer URL, whatever URL the server saw', async () => {
  const ctx = await setupTest();

  const signed = ctx.buildRequest({ path: '/move/accept', body: '{}' });

  const rewritten = new Request('https://proxy.example/move/accept', {
    method: 'POST',
    headers: signed.headers,
    body: await signed.arrayBuffer(),
  });

  const response = await ctx.respond(rewritten);

  expect(response.status).toBe(200);
});

test.each(['?', '?a=1'])('it takes a request signed for a URL that ends in %s', async (suffix) => {
  const ctx = await setupTest();

  const response = await ctx.respond(
    ctx.buildRequest({ path: `/move/set/index${suffix}`, method: 'GET' }),
  );

  // the signature holds, so the refusal is the missing ticket's
  expect(response.status).toBe(409);
});

test('it refuses a read that names no ticket', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({ path: '/move/set/index', method: 'GET' });

  const response = await ctx.respond(request);
  const answer = await ctx.readAnswer(request, response);
  const body: unknown = await answer.json();

  expect({ body, reads: ctx.tickets.readIndex.mock.calls }).toStrictEqual({
    body: buildRefused('NO_TICKET', 'this host has no such ticket'),
    reads: [],
  });
});

test.each([
  ['whole', {}, 0, 200],
  ['from a byte on', { range: 'bytes=512-' }, 512, 206],
])('it serves a file %s under the signed ticket', async (_label, headers, fromByte, status) => {
  const ctx = await setupTest();

  const hex = 'ab'.repeat(32);

  ctx.tickets.openBlob.mockResolvedValue(new Blob(['the bytes']).stream());

  const response = await ctx.respond(
    ctx.buildRequest({
      path: `/move/set/blob/${hex}`,
      method: 'GET',
      headers: { ...buildTicketHeader('6f1d0f0e-5a57-4a53-9d0e-0d6a4d8f0a11'), ...headers },
    }),
  );

  expect({
    status: response.status,
    text: await response.text(),
    reads: ctx.tickets.openBlob.mock.calls,
  }).toStrictEqual({
    status,
    text: 'the bytes',
    reads: [
      [
        '6f1d0f0e-5a57-4a53-9d0e-0d6a4d8f0a11',
        expect.objectContaining({ issuer: ctx.source.issuer }),
        { digest: `sha256:${hex}`, fromByte },
      ],
    ],
  });
});

test.each([
  ['a range that ends', 'ab'.repeat(32), { range: 'bytes=0-9' }],
  ['a name that is no digest', '../../etc/passwd', {}],
])('it refuses a read of a file with %s', async (_label, name, headers) => {
  const ctx = await setupTest();

  const response = await ctx.respond(
    ctx.buildRequest({
      path: `/move/set/blob/${encodeURIComponent(name)}`,
      method: 'GET',
      headers: { ...buildTicketHeader('6f1d0f0e-5a57-4a53-9d0e-0d6a4d8f0a11'), ...headers },
    }),
  );

  expect({ status: response.status, reads: ctx.tickets.openBlob.mock.calls }).toStrictEqual({
    status: 400,
    reads: [],
  });
});

test('it cuts a file that it serves once trust in the reader ends', async () => {
  const ctx = await setupTest();

  // a file whose second chunk never comes
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(new Uint8Array([1]));
    },
  });

  ctx.tickets.openBlob.mockResolvedValue(body);

  const response = await ctx.respond(
    ctx.buildRequest({
      path: `/move/set/blob/${'ab'.repeat(32)}`,
      method: 'GET',
      headers: buildTicketHeader('6f1d0f0e-5a57-4a53-9d0e-0d6a4d8f0a11'),
    }),
  );

  ctx.trustEnd.abort(new Error('trust ended'));

  await expect(response.arrayBuffer()).rejects.toThrow('trust ended');
});

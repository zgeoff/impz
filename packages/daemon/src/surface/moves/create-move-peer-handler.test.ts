import { expect, mock, test } from 'bun:test';
import { buildContentDigest } from '../../identity/trust/build-content-digest';
import { buildPeerRanges } from '../../imp-ops/moves/build-peer-ranges';
import { buildTicketHeader } from '../../imp-ops/moves/build-ticket-header';
import { MOVE_PART_HEADER } from '../../imp-ops/moves/move-header';
import type { MovePeerCalls } from '../../imp-ops/moves/move-receiver';
import { MoveRequestError } from '../../imp-ops/moves/move-request-error';
import { readPeerResponse } from '../../imp-ops/moves/read-peer-response';
import { signPeerRequest } from '../../imp-ops/moves/sign-peer-request';
import type { AuditedCall } from '../../platform/audit/api-audit';
import type { TrustedIssuerRecord } from '../../platform/db/list-trusted-issuers';
import { writePeerNonce } from '../../platform/db/write-peer-nonce';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import {
  buildTrustedRecord,
  createStubPeerHost,
} from '../../test-utils/imp-ops/create-stub-peer-host';
import type { StubPeerHost } from '../../test-utils/imp-ops/create-stub-peer-host';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { createMovePeerHandler } from './create-move-peer-handler';

interface RequestSpec {
  readonly step: string;

  // what follows the step in the URL, such as a bare "?"
  readonly suffix?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | string;

  // the signer, when the request is not the source's own
  readonly by?: StubPeerHost;

  // the signing time, in ms
  readonly atMs?: number;
}

async function setupTest(overrides: Partial<MovePeerCalls> = {}) {
  const TARGET_URL = 'http://100.64.0.2:7070';
  const SOURCE_ADDRESS = '100.64.0.1';
  const NOW_MS = 1_800_000_000_000;

  const OFFER_REPLY = {
    needsImage: false,
    needsSystemDrive: false,
    storage: 'xfs' as const,
    keepsMaxMemory: true,
    keepsLeases: true,
    keepsPublicEgress: true,
    keepsBackupOff: true,
  };

  const database = await createTestDatabase();

  const trustedByTarget: TrustedIssuerRecord[] = [];
  const trustedBySource: TrustedIssuerRecord[] = [];

  const source = await createStubPeerHost(trustedBySource);
  const target = await createStubPeerHost(trustedByTarget, () => NOW_MS);
  const third = await createStubPeerHost([]);

  trustedBySource.push(buildTrustedRecord(target, 'target'));
  trustedByTarget.push(buildTrustedRecord(source, 'source'), buildTrustedRecord(third, 'third'));

  const row = buildMockMoveTicketRow({
    id: 'ticket-id',
    name: 'dev',
    imp_id: 'imp-1',
    peer_issuer: source.issuer,
    stream_by: NOW_MS + 600_000,
  });

  const audits: { call: AuditedCall; failure: unknown }[] = [];

  const calls = {
    ranges: buildPeerRanges(null),
    requireTicket: mock(() =>
      Promise.resolve({
        row,
        ticket: { id: 'ticket-id', secret: 'ticket-secret' },
      }),
    ),
    readPeerUrl: () => Promise.resolve(TARGET_URL),
    claimNonce: mock((issuer: string, nonce: string, createdAtMs: number) =>
      writePeerNonce(database.db, { issuer, nonce, createdAtMs }, () => NOW_MS),
    ),
    readDeadline: mock<MovePeerCalls['readDeadline']>(() =>
      Promise.resolve({ expiresAt: row.stream_by, survivesExpiry: false }),
    ),
    offer: mock<MovePeerCalls['offer']>(() => Promise.resolve(OFFER_REPLY)),
    receive: mock<MovePeerCalls['receive']>(() => Promise.resolve({ kind: 'part', part: 0 })),
    commit: mock<MovePeerCalls['commit']>(() => Promise.resolve({ isCommitted: true })),
    abort: mock<MovePeerCalls['abort']>(() => Promise.resolve({ isCommitted: false })),
    ...overrides,
  };

  const handler = createMovePeerHandler({
    calls,
    audit: {
      record: (call, failure) => {
        audits.push({ call, failure });
      },
    },
    signer: target.signer,
    now: () => NOW_MS,
  });

  const buildRequest = (spec: Readonly<RequestSpec>): Request => {
    const by = spec.by ?? source;
    const url = `${TARGET_URL}/move/${spec.step}${spec.suffix ?? ''}`;
    const bytes = typeof spec.body === 'string' ? new TextEncoder().encode(spec.body) : spec.body;

    const headers = signPeerRequest(
      {
        issuer: by.issuer,
        sign: by.signer.sign,
        now: () => spec.atMs ?? NOW_MS,
      },
      {
        url,
        headers: {
          ...buildTicketHeader('ticket-id.ticket-secret'),
          ...spec.headers,
        },
        bytes,
      },
    );

    return new Request(url, {
      method: 'POST',
      headers,
      ...(bytes !== undefined && { body: bytes }),
    });
  };

  return {
    nowMs: NOW_MS,
    targetUrl: TARGET_URL,
    offerReply: OFFER_REPLY,
    source,
    target,
    third,
    row,
    calls,
    audits,
    buildRequest,
    respond: (request: Request, address: string | null = SOURCE_ADDRESS) =>
      handler.respond(request, address),
    countNonces: async () => {
      const rows = await runSql(database.db, 'SELECT count(*) AS count FROM peer_nonces');

      return rows;
    },
    trustedByTarget,
  };
}

test('it answers a signed offer with the offer reply, signed for that request', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({
    step: 'offer',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ imageDigest: 'sha256:abc' }),
  });

  const response = await ctx.respond(request);

  expect(
    readPeerResponse(
      { readIssuer: ctx.source.signer.readIssuer },
      {
        path: '/move/offer',
        issuer: ctx.target.issuer,
        request: {
          method: 'POST',
          targetUri: request.url,
          headers: request.headers,
        },
        response,
      },
    ),
  ).resolves.toBeInstanceOf(Response);
});

test('it reads the offer reply of a signed offer from the plain JSON an older source posts', async () => {
  const ctx = await setupTest();

  const response = await ctx.respond(
    ctx.buildRequest({
      step: 'offer',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imageDigest: 'sha256:abc' }),
    }),
  );

  const body: unknown = await response.json();

  expect(body).toStrictEqual(ctx.offerReply);

  expect(ctx.calls.offer).toHaveBeenCalledExactlyOnceWith(
    { issuer: ctx.source.issuer, keyX: ctx.source.key.x },
    { imageDigest: 'sha256:abc', receivedImageDigest: null },
  );
});

test.each([
  ['no peer address', null],
  ['a LAN address', '192.168.1.5'],
  ['a public address', '203.0.113.9'],
  ['loopback', '127.0.0.1'],
  ['an address just past the tailnet range', '100.128.0.1'],
  ['an IPv4-mapped LAN address', '::ffff:192.168.1.5'],
  ['a public IPv6 address', '2001:db8::1'],
  ['an IPv6 address past the tailnet prefix', 'fd7a:115c:a1e1::5'],
  ['a host name', 'peer.example'],
  ['an empty address', ''],
])('it refuses a call from %s, unsigned and with no nonce', async (_label, address) => {
  const ctx = await setupTest();
  const response = await ctx.respond(ctx.buildRequest({ step: 'commit' }), address);
  const body: unknown = await response.json();

  expect(response.status).toBe(403);
  expect(response.headers.get('signature')).toBeNull();

  expect(body).toStrictEqual({
    defined: false,
    code: 'FORBIDDEN',
    message: 'moves come only over the tailnet',
    error: 'moves come only over the tailnet',
  });

  expect(ctx.calls.requireTicket).not.toHaveBeenCalled();
  expect(ctx.calls.commit).not.toHaveBeenCalled();
});

test('it refuses a request with no signature, unsigned, and reads no ticket', async () => {
  const ctx = await setupTest();

  const response = await ctx.respond(
    new Request(`${ctx.targetUrl}/move/commit`, {
      method: 'POST',
      headers: buildTicketHeader('ticket-id.ticket-secret'),
    }),
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(401);
  expect(response.headers.get('signature')).toBeNull();

  expect(body).toMatchObject({
    code: 'UNAUTHORIZED',
    message: 'the request carries no signature',
  });

  expect(ctx.calls.requireTicket).not.toHaveBeenCalled();
});

test('it refuses a request that a key it does not trust signed, writes no nonce, and reads no ticket', async () => {
  const ctx = await setupTest();
  const stranger = await createStubPeerHost([]);
  const response = await ctx.respond(ctx.buildRequest({ step: 'commit', by: stranger }));
  const rows = await ctx.countNonces();

  expect(response.status).toBe(401);
  expect(response.headers.get('signature')).toBeNull();
  expect(rows).toStrictEqual([{ count: 0 }]);
  expect(ctx.calls.requireTicket).not.toHaveBeenCalled();
});

test('it writes no nonce for 1000 requests of a host it does not trust', async () => {
  const ctx = await setupTest();
  const stranger = await createStubPeerHost([]);

  const answers = await Promise.all(
    Array.from({ length: 1000 }, () =>
      ctx.respond(ctx.buildRequest({ step: 'commit', by: stranger })),
    ),
  );

  const rows = await ctx.countNonces();

  expect(answers.every((answer) => answer.status === 401)).toBe(true);
  expect(rows).toStrictEqual([{ count: 0 }]);
});

test.each([
  {
    row: 'a changed path',
    change: (request: Request) =>
      new Request(request.url.replace('/commit', '/abort'), {
        method: 'POST',
        headers: request.headers,
      }),
  },
  {
    row: 'a changed ticket',
    change: (request: Request) => {
      const headers = new Headers(request.headers);

      headers.set('imp-move-ticket', 'ticket-id.another-secret');

      return new Request(request.url, { method: 'POST', headers });
    },
  },
])('it refuses a signed request with $row, and writes no nonce', async (row) => {
  const ctx = await setupTest();
  const response = await ctx.respond(row.change(ctx.buildRequest({ step: 'commit' })));
  const rows = await ctx.countNonces();

  expect(response.status).toBe(401);
  expect(rows).toStrictEqual([{ count: 0 }]);
  expect(ctx.calls.commit).not.toHaveBeenCalled();
});

test('it refuses a part with a changed part number, and writes no nonce', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({
    step: 'receive',
    headers: { [MOVE_PART_HEADER]: '0' },
    body: 'frames',
  });

  const headers = new Headers(request.headers);

  headers.set(MOVE_PART_HEADER, '1');

  const response = await ctx.respond(
    new Request(request.url, { method: 'POST', headers, body: 'frames' }),
  );

  const rows = await ctx.countNonces();

  expect(response.status).toBe(401);
  expect(rows).toStrictEqual([{ count: 0 }]);
  expect(ctx.calls.receive).not.toHaveBeenCalled();
});

test('it refuses a signature that leaves out a header the request carries', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({ step: 'receive', body: 'frames' });

  const headers = new Headers(request.headers);

  headers.set(MOVE_PART_HEADER, '0');

  const response = await ctx.respond(
    new Request(request.url, { method: 'POST', headers, body: 'frames' }),
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(401);

  expect(body).toMatchObject({
    message: `the signature does not cover ${MOVE_PART_HEADER}`,
  });
});

test.each([
  { row: '60 s old', offsetMs: -60_000, status: 200 },
  { row: '61 s old', offsetMs: -61_000, status: 401 },
  { row: '5 s ahead', offsetMs: 5000, status: 200 },
  { row: '6 s ahead', offsetMs: 6000, status: 401 },
])('it answers $status for a request signed $row', async (row) => {
  const ctx = await setupTest();

  const response = await ctx.respond(
    ctx.buildRequest({ step: 'commit', atMs: ctx.nowMs + row.offsetMs }),
  );

  expect(response.status).toBe(row.status);
});

test('it writes no nonce for a request signed 61 s ago or 6 s ahead', async () => {
  const ctx = await setupTest();

  await ctx.respond(ctx.buildRequest({ step: 'commit', atMs: ctx.nowMs - 61_000 }));
  await ctx.respond(ctx.buildRequest({ step: 'commit', atMs: ctx.nowMs + 6000 }));

  const rows = await ctx.countNonces();

  expect(rows).toStrictEqual([{ count: 0 }]);
});

test('it refuses a copy of a request it answered, and acts once for two sent at the same moment', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({ step: 'commit' });

  const answers = await Promise.all([
    ctx.respond(new Request(request.url, { method: 'POST', headers: request.headers })),
    ctx.respond(new Request(request.url, { method: 'POST', headers: request.headers })),
  ]);

  const statuses = answers.map((answer) => answer.status).toSorted((left, right) => left - right);

  expect(statuses).toStrictEqual([200, 409]);
  expect(ctx.calls.commit).toHaveBeenCalledOnce();
});

test('it refuses a trusted host that presents a ticket made for another host, and writes no nonce', async () => {
  const ctx = await setupTest();
  const response = await ctx.respond(ctx.buildRequest({ step: 'commit', by: ctx.third }));
  const body: unknown = await response.json();
  const rows = await ctx.countNonces();

  expect(response.status).toBe(403);

  expect(body).toMatchObject({
    message: 'this move ticket was not made for this host',
  });

  expect(rows).toStrictEqual([{ count: 0 }]);
  expect(ctx.calls.commit).not.toHaveBeenCalled();
});

test('it refuses a trusted host that signs a request with no known ticket, and writes no nonce', async () => {
  const ctx = await setupTest({
    requireTicket: () =>
      Promise.reject(new MoveRequestError('UNAUTHORIZED', 'unknown move ticket')),
  });

  const response = await ctx.respond(ctx.buildRequest({ step: 'abort' }));
  const rows = await ctx.countNonces();

  expect(response.status).toBe(401);
  expect(rows).toStrictEqual([{ count: 0 }]);
});

test('it refuses a ticket that names no host, as it was made before tickets did', async () => {
  const ctx = await setupTest({
    requireTicket: () =>
      Promise.resolve({
        row: buildMockMoveTicketRow({ id: 'ticket-id', peer_issuer: null }),
        ticket: { id: 'ticket-id', secret: 'ticket-secret' },
      }),
  });

  const response = await ctx.respond(ctx.buildRequest({ step: 'commit' }));

  expect(response.status).toBe(403);
});

test('it signs the answer of a refused call, with the status and the request it answers', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({ step: 'commit', by: ctx.third });

  const response = await ctx.respond(request);

  expect(response.status).toBe(403);

  expect(
    readPeerResponse(
      { readIssuer: ctx.source.signer.readIssuer },
      {
        path: '/move/commit',
        issuer: ctx.target.issuer,
        request: {
          method: 'POST',
          targetUri: request.url,
          headers: request.headers,
        },
        response,
      },
    ),
  ).resolves.toBeInstanceOf(Response);
});

test('it signs an answer so that another request is not the one it answers', async () => {
  const ctx = await setupTest();

  const answered = ctx.buildRequest({ step: 'commit' });
  const another = ctx.buildRequest({ step: 'commit' });

  const response = await ctx.respond(answered);

  expect(
    readPeerResponse(
      { readIssuer: ctx.source.signer.readIssuer },
      {
        path: '/move/commit',
        issuer: ctx.target.issuer,
        request: {
          method: 'POST',
          targetUri: another.url,
          headers: another.headers,
        },
        response,
      },
    ),
  ).rejects.toThrow('does not match');
});

test('it refuses an offer whose body does not match its digest, and reads no offer', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({
    step: 'offer',
    body: '{"imageDigest":"a"}',
  });

  const response = await ctx.respond(
    new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: '{"imageDigest":"b"}',
    }),
  );

  expect(response.status).toBe(400);
  expect(ctx.calls.offer).not.toHaveBeenCalled();
});

test('it tells the receiver that a part does not match its digest, with no byte of it', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({
    step: 'receive',
    headers: { [MOVE_PART_HEADER]: '0' },
    body: new Uint8Array([1, 2, 3]),
  });

  await ctx.respond(
    new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: new Uint8Array([1, 2, 4]),
    }),
  );

  expect(ctx.calls.receive).toHaveBeenCalledExactlyOnceWith(
    { issuer: ctx.source.issuer, keyX: ctx.source.key.x },
    expect.anything(),
    {
      part: 0,
      isFinish: false,
      body: new Uint8Array([1, 2, 4]),
      isBodyValid: false,
    },
  );
});

test('it takes the digest of the body a part carries', async () => {
  const ctx = await setupTest();

  const body = new Uint8Array([1, 2, 3]);

  const request = ctx.buildRequest({
    step: 'receive',
    headers: { [MOVE_PART_HEADER]: '0' },
    body,
  });

  expect(request.headers.get('content-digest')).toBe(buildContentDigest(body));

  await ctx.respond(request);

  expect(ctx.calls.receive).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ issuer: ctx.source.issuer }),
    expect.anything(),
    { part: 0, isFinish: false, body, isBodyValid: true },
  );
});

test('it refuses a body that its length says is over the part limit, before it reads it', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({
    step: 'receive',
    headers: {
      [MOVE_PART_HEADER]: '0',
      'content-length': String(64 * 1024 * 1024),
    },
    body: 'frames',
  });

  const response = await ctx.respond(request);

  expect(response.status).toBe(413);
  expect(ctx.calls.receive).not.toHaveBeenCalled();
});

test('it refuses a call after the ticket ran out, with a 410', async () => {
  const ctx = await setupTest({
    readDeadline: () => Promise.resolve({ expiresAt: ctx.nowMs - 1, survivesExpiry: false }),
  });

  const response = await ctx.respond(ctx.buildRequest({ step: 'commit' }));

  expect(response.status).toBe(410);
  expect(ctx.calls.commit).not.toHaveBeenCalled();
});

test('it takes a call that outlives its ticket, such as an abort', async () => {
  const ctx = await setupTest({
    readDeadline: () => Promise.resolve({ expiresAt: ctx.nowMs - 1, survivesExpiry: true }),
  });

  const response = await ctx.respond(ctx.buildRequest({ step: 'abort' }));

  expect(response.status).toBe(200);
});

test('it audits a refused call with its failure, the host that signed it and no imp', async () => {
  const ctx = await setupTest({
    requireTicket: () =>
      Promise.reject(new MoveRequestError('UNAUTHORIZED', 'unknown move ticket')),
  });

  await ctx.respond(ctx.buildRequest({ step: 'abort' }));

  expect(ctx.audits).toStrictEqual([
    {
      call: {
        procedure: 'move.abort',
        actor: { kind: 'host', display: 'source' },
        imp: null,
        startedAt: ctx.nowMs,
      },
      failure: new MoveRequestError('UNAUTHORIZED', 'unknown move ticket'),
    },
  ]);
});

test('it audits a commit with the imp its ticket names, as the host that signed it', async () => {
  const ctx = await setupTest();

  await ctx.respond(ctx.buildRequest({ step: 'commit' }));

  expect(ctx.audits).toStrictEqual([
    {
      call: {
        procedure: 'move.commit',
        actor: { kind: 'host', display: 'source' },
        imp: { id: 'imp-1', project: null, name: 'dev' },
        startedAt: ctx.nowMs,
      },
      failure: null,
    },
  ]);
});

test('it answers a stream part it took with 202 and the part', async () => {
  const ctx = await setupTest({
    receive: () => Promise.resolve({ kind: 'part' as const, part: 3 }),
  });

  const response = await ctx.respond(
    ctx.buildRequest({
      step: 'receive',
      headers: { [MOVE_PART_HEADER]: '3' },
      body: 'frames',
    }),
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(202);
  expect(body).toStrictEqual({ part: 3 });
});

test('it answers the finish of a stream with the receipt', async () => {
  const ctx = await setupTest({
    receive: () =>
      Promise.resolve({
        kind: 'receipt' as const,
        receipt: { body: '{}', mac: 'ab' },
      }),
  });

  const response = await ctx.respond(
    ctx.buildRequest({
      step: 'receive',
      headers: { 'x-imp-move-finish': '1' },
    }),
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(200);
  expect(body).toStrictEqual({ body: '{}', mac: 'ab' });
});

test('it answers a stream that fails inside the target with 500 and the failure', async () => {
  const ctx = await setupTest({
    receive: () => Promise.reject(new Error('the disk went away')),
  });

  const response = await ctx.respond(
    ctx.buildRequest({
      step: 'receive',
      headers: { [MOVE_PART_HEADER]: '0' },
      body: 'frames',
    }),
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(500);

  expect(body).toStrictEqual({
    defined: false,
    code: 'INTERNAL_SERVER_ERROR',
    message: 'the disk went away',
    error: 'the disk went away',
  });
});

test('it answers a signed call to a step that does not exist with a signed 404, and writes no nonce', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({ step: 'nowhere' });

  const response = await ctx.respond(request);

  expect(response.status).toBe(404);

  expect(
    readPeerResponse(
      { readIssuer: ctx.source.signer.readIssuer },
      {
        path: '/move/nowhere',
        issuer: ctx.target.issuer,
        request: {
          method: 'POST',
          targetUri: request.url,
          headers: request.headers,
        },
        response,
      },
    ),
  ).resolves.toBeInstanceOf(Response);

  const nonces = await ctx.countNonces();

  expect(nonces).toStrictEqual([{ count: 0 }]);
});

test('it checks a request against its own peer URL, whatever URL the server saw', async () => {
  const ctx = await setupTest();

  const signed = ctx.buildRequest({ step: 'commit' });

  const rewritten = new Request('https://proxy.example/move/commit', {
    method: 'POST',
    headers: signed.headers,
  });

  const response = await ctx.respond(rewritten);

  expect(response.status).toBe(200);
});

test.each([
  { row: 'a bare question mark', suffix: '?' },
  { row: 'a query', suffix: '?a=1' },
])('it takes a request signed for a URL with $row', async (row) => {
  const ctx = await setupTest();
  const response = await ctx.respond(ctx.buildRequest({ step: 'commit', suffix: row.suffix }));

  expect(response.status).toBe(200);
});

test('it refuses with a 429 a request from an issuer that holds its limit of live nonces', async () => {
  const ctx = await setupTest({
    claimNonce: () => Promise.resolve('full' as const),
  });

  const response = await ctx.respond(ctx.buildRequest({ step: 'commit' }));

  expect(response.status).toBe(429);
});

test('it answers a commit that fails with an error carrying a code of its own as an internal error', async () => {
  const ctx = await setupTest({
    commit: () =>
      Promise.reject(
        Object.assign(new Error('ENOENT: no such file, open /var/lib/impd/moves/dev'), {
          code: 'ENOENT',
        }),
      ),
  });

  const response = await ctx.respond(ctx.buildRequest({ step: 'commit' }));
  const body: unknown = await response.json();

  expect({ status: response.status, body }).toStrictEqual({
    status: 500,
    body: {
      defined: false,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal server error',
      error: 'Internal server error',
    },
  });
});

test('it answers an abort the target refuses with the status of its code and no status in the body', async () => {
  const ctx = await setupTest({
    abort: () =>
      Promise.reject(new MoveRequestError('GONE', 'the commit window ended; reissue the ticket')),
  });

  const response = await ctx.respond(ctx.buildRequest({ step: 'abort' }));
  const body: unknown = await response.json();

  expect({ status: response.status, body }).toStrictEqual({
    status: 410,
    body: {
      defined: false,
      code: 'GONE',
      message: 'the commit window ended; reissue the ticket',
      error: 'the commit window ended; reissue the ticket',
    },
  });
});

import { expect, mock, test } from 'bun:test';
import { buildContentDigest } from '../../identity/trust/build-content-digest';
import { buildPeerRanges } from '../../imp-ops/moves/build-peer-ranges';
import { MOVE_TICKET_HEADER, buildTicketHeader } from '../../imp-ops/moves/build-ticket-header';
import { createSendTickets } from '../../imp-ops/moves/create-send-tickets';
import { MOVE_PART_HEADER } from '../../imp-ops/moves/move-header';
import type { MovePeerCalls } from '../../imp-ops/moves/move-receiver';
import { MoveRequestError } from '../../imp-ops/moves/move-request-error';
import { readPeerResponse } from '../../imp-ops/moves/read-peer-response';
import { requireMoveTicket } from '../../imp-ops/moves/require-move-ticket';
import { signPeerRequest } from '../../imp-ops/moves/sign-peer-request';
import type { AuditedCall } from '../../platform/audit/api-audit';
import { readImpById } from '../../platform/db/list-imps';
import type { TrustedIssuerRecord } from '../../platform/db/list-trusted-issuers';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { writePeerNonce } from '../../platform/db/write-peer-nonce';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import {
  buildTrustedRecord,
  createStubPeerHost,
} from '../../test-utils/imp-ops/create-stub-peer-host';
import type { StubPeerHost } from '../../test-utils/imp-ops/create-stub-peer-host';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { readPartDigest } from '../../test-utils/vm/read-part-digest';
import { seedMissingPartDigests } from '../../test-utils/vm/seed-missing-part-digests';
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
    open: mock<MovePeerCalls['open']>(() =>
      Promise.resolve({
        ticket: 'id.secret',
        firstReadByMs: NOW_MS + 1_800_000,
        needsSystemDrive: false,
        format: 'disk',
      }),
    ),
    ...overrides,
  };

  const sendTickets = createSendTickets({
    db: database.db,
    signer: target.signer,
    imps: { destroyImp: () => Promise.reject(new Error('a peer step destroys no imp')) },
    releaseName: () => Promise.resolve(),
    now: () => NOW_MS,
  });

  const handler = createMovePeerHandler({
    calls,
    sends: sendTickets.calls,
    sets: {
      readSetReader: () => Promise.resolve(null),
      recordRead: sendTickets.calls.recordRead,
      reads: {
        readIndex: () => Promise.resolve(undefined),
        readBlob: () => Promise.resolve(null),
      },
    },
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

test('it hands a signed open call to the receiver with the checkpoints that the set carries', async () => {
  const ctx = await setupTest();

  await ctx.respond(
    ctx.buildRequest({
      step: 'open',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'web',
        project: null,
        bytes: 4096,
        diskBytes: 8192,
        formats: ['disk'],
        checkpoints: 3,
        checkpointBytes: 3 * 1024 ** 2,
        maxCheckpointDiskBytes: 8192,
      }),
    }),
  );

  expect(ctx.calls.open).toHaveBeenCalledExactlyOnceWith(
    { issuer: ctx.source.issuer, keyX: ctx.source.key.x },
    { nonce: expect.any(String), createdAtMs: expect.any(Number) },
    {
      name: 'web',
      project: null,
      bytes: 4096,
      diskBytes: 8192,
      formats: ['disk'],
      checkpoints: 3,
      checkpointBytes: 3 * 1024 ** 2,
      maxCheckpointDiskBytes: 8192,
    },
  );
});

test('it hands a signed open call to the receiver with the caller, the nonce and the input, and no checkpoints from a sender that sends none', async () => {
  const ctx = await setupTest();

  const response = await ctx.respond(
    ctx.buildRequest({
      step: 'open',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'web',
        project: null,
        bytes: 4096,
        diskBytes: 8192,
        formats: ['disk'],
      }),
    }),
  );

  const body: unknown = await response.json();

  expect({ status: response.status, body }).toStrictEqual({
    status: 200,
    body: {
      ticket: 'id.secret',
      firstReadByMs: ctx.nowMs + 1_800_000,
      needsSystemDrive: false,
      format: 'disk',
    },
  });

  expect(ctx.calls.open).toHaveBeenCalledExactlyOnceWith(
    { issuer: ctx.source.issuer, keyX: ctx.source.key.x },
    { nonce: expect.any(String), createdAtMs: expect.any(Number) },
    {
      name: 'web',
      project: null,
      bytes: 4096,
      diskBytes: 8192,
      formats: ['disk'],
      checkpoints: 0,
      checkpointBytes: 0,
      maxCheckpointDiskBytes: 0,
    },
  );
});

test('it refuses an open call whose body changed after it was signed, and claims no nonce', async () => {
  const ctx = await setupTest();

  const signed = ctx.buildRequest({
    step: 'open',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'web',
      project: null,
      bytes: 4096,
      diskBytes: 8192,
      formats: ['disk'],
    }),
  });

  const altered = new Request(signed.url, {
    method: 'POST',
    headers: signed.headers,
    body: JSON.stringify({
      name: 'web',
      project: null,
      bytes: 1,
      diskBytes: 8192,
      formats: ['disk'],
    }),
  });

  const response = await ctx.respond(altered);
  const nonces = await ctx.countNonces();

  expect({ status: response.status, nonces }).toStrictEqual({
    status: 400,
    nonces: [{ count: 0 }],
  });

  expect(ctx.calls.open).not.toHaveBeenCalled();
});

test('it answers a refusal of an open call as the receiver worded it', async () => {
  const ctx = await setupTest({
    open: mock<MovePeerCalls['open']>(() =>
      Promise.reject(
        new MoveRequestError('CONFLICT', 'the name of this move is in use on this host'),
      ),
    ),
  });

  const response = await ctx.respond(
    ctx.buildRequest({
      step: 'open',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'web',
        project: null,
        bytes: 4096,
        diskBytes: 8192,
        formats: ['disk'],
      }),
    }),
  );

  const body: unknown = await response.json();

  expect({ status: response.status, body }).toStrictEqual({
    status: 409,
    body: expect.objectContaining({
      code: 'CONFLICT',
      error: 'the name of this move is in use on this host',
    }),
  });
});

test('it keeps the text of an unplanned failure out of the answer to an open call', async () => {
  const ctx = await setupTest({
    open: mock<MovePeerCalls['open']>(() =>
      Promise.reject(new Error('cannot write /var/lib/imp/secret-file')),
    ),
  });

  const response = await ctx.respond(
    ctx.buildRequest({
      step: 'open',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'web',
        project: null,
        bytes: 4096,
        diskBytes: 8192,
        formats: ['disk'],
      }),
    }),
  );

  const text = await response.text();

  expect({ status: response.status, hasPath: text.includes('/var/lib/imp') }).toStrictEqual({
    status: 500,
    hasPath: false,
  });
});

test('it refuses an open call that a key it does not trust signed, and opens no ticket', async () => {
  const ctx = await setupTest();
  const stranger = await createStubPeerHost([]);

  const response = await ctx.respond(
    ctx.buildRequest({
      step: 'open',
      by: stranger,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'web',
        project: null,
        bytes: 4096,
        diskBytes: 8192,
        formats: ['disk'],
      }),
    }),
  );

  const nonces = await ctx.countNonces();

  expect({
    status: response.status,
    signed: response.headers.get('signature'),
    nonces,
  }).toStrictEqual({
    status: 401,
    signed: null,
    nonces: [{ count: 0 }],
  });

  expect(ctx.calls.open).not.toHaveBeenCalled();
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

test.each(['commit', 'open', 'send/done'])(
  'it refuses a call to %s whose ticket header the signature does not cover, and writes no nonce',
  async (step) => {
    const ctx = await setupTest();

    const url = `${ctx.targetUrl}/move/${step}`;

    const signed = signPeerRequest(
      { issuer: ctx.source.issuer, sign: ctx.source.signer.sign, now: () => ctx.nowMs },
      { url, headers: {} },
    );

    const headers = new Headers({ ...signed, ...buildTicketHeader('ticket-id.ticket-secret') });

    const response = await ctx.respond(new Request(url, { method: 'POST', headers }));
    const body: unknown = await response.json();
    const rows = await ctx.countNonces();

    expect(response.status).toBe(401);
    expect(body).toMatchObject({ message: `the signature does not cover ${MOVE_TICKET_HEADER}` });
    expect(rows).toStrictEqual([{ count: 0 }]);
    expect(ctx.calls.requireTicket).not.toHaveBeenCalled();
  },
);

test('it refuses a signed call to a step of a stream that carries no ticket, and writes no nonce', async () => {
  const database = await createTestDatabase();

  const ctx = await setupTest({
    requireTicket: (request) => requireMoveTicket(database.db, request),
  });

  const url = `${ctx.targetUrl}/move/commit`;

  const headers = signPeerRequest(
    { issuer: ctx.source.issuer, sign: ctx.source.signer.sign, now: () => ctx.nowMs },
    { url, headers: {} },
  );

  const response = await ctx.respond(new Request(url, { method: 'POST', headers }));
  const body: unknown = await response.json();
  const rows = await ctx.countNonces();

  expect(response.status).toBe(401);
  expect(body).toMatchObject({ message: 'no move ticket in the Imp-Move-Ticket header' });
  expect(rows).toStrictEqual([{ count: 0 }]);
  expect(ctx.calls.commit).not.toHaveBeenCalled();
});

test.each([
  { path: '/move/set/index', method: 'GET' },
  { path: '/move/send/done', method: 'POST' },
] as const)(
  'it refuses a signed $method of $path that carries no ticket, and writes no nonce',
  async (row) => {
    const peer = await createSetPeer();

    await peer.publishSleep();

    const answer = await peer.respond(peer.buildRequest(row.path, { method: row.method }));
    const body: unknown = await answer.json();
    const nonces = await peer.countNonces();

    expect(answer.status).toBe(401);
    expect(body).toMatchObject({ message: 'no move ticket in the Imp-Move-Ticket header' });
    expect(nonces).toStrictEqual([{ count: 0 }]);
  },
);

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

test('it answers a signed read of a set index with the index that the publish stored', async () => {
  const peer = await createSetPeer();
  const published = await peer.publishSleep();

  const request = peer.buildRequest('/move/set/index', { ticket: peer.ticket });

  const response = await peer.respond(request);
  const answer = await peer.readAnswer(request, response);
  const index: unknown = await answer.json();

  expect(index).toMatchObject({
    schemaVersion: 2,
    manifests: [{ digest: published.descriptor.artifacts[0]?.digest }],
  });
});

test('it signs an index answer with the digest that the publish stored, and hashes nothing', async () => {
  const hex = 'cd'.repeat(32);

  const peer = await createSetPeer({
    reads: {
      readIndex: () => Promise.resolve({ text: '{}', digest: `sha256:${hex}` }),
      readBlob: () => Promise.resolve(null),
    },
  });

  await peer.openSend(peer.ticket);

  const request = peer.buildRequest('/move/set/index', { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect({
    status: answer.status,
    digest: answer.headers.get('content-digest'),
    isSigned: answer.headers.has('signature'),
  }).toStrictEqual({
    status: 200,
    digest: `sha-256=:${Buffer.from(hex, 'hex').toString('base64')}:`,
    isSigned: true,
  });
});

test('it signs a blob answer before a byte of its body exists, from the digest that the route names', async () => {
  const hex = 'ab'.repeat(32);

  const peer = await createSetPeer({
    reads: {
      readIndex: () => Promise.resolve(undefined),
      readBlob: () =>
        Promise.resolve({
          // a body that never produces a byte, so only the headers can have been signed
          open: () => new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }),
        }),
    },
  });

  await peer.openSend(peer.ticket);

  const request = peer.buildRequest(`/move/set/blob/${hex}`, { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect({
    status: answer.status,
    isSigned: answer.headers.has('signature') && answer.headers.has('signature-input'),
    digest: answer.headers.get('content-digest'),
  }).toStrictEqual({
    status: 200,
    isSigned: true,
    digest: `sha-256=:${Buffer.from(hex, 'hex').toString('base64')}:`,
  });
});

test('it serves the bytes of a blob under the Content-Digest of those bytes', async () => {
  const peer = await createSetPeer();
  const published = await peer.publishSleep();

  const request = peer.buildRequest(`/move/set/blob/${published.memHex}`, { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect({
    digest: answer.headers.get('content-digest'),
    body: await answer.text(),
  }).toStrictEqual({
    digest: buildContentDigest(new TextEncoder().encode('the memory')),
    body: 'the memory',
  });
});

test('it refuses a read of a set from a host that no trusted key signed, unsigned and with no nonce', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const request = peer.buildRequest('/move/set/index', { ticket: peer.ticket, by: peer.outsider });

  const answer = await peer.respond(request);
  const nonces = await peer.countNonces();

  expect({
    status: answer.status,
    isSigned: answer.headers.has('signature'),
    nonces,
  }).toStrictEqual({
    status: 401,
    isSigned: false,
    nonces: [{ count: 0 }],
  });
});

test.each([
  {
    name: 'no open send carries the ticket',
    ticket: 'other.secret',
    by: 'receiverHost',
    status: 401,
  },
  { name: 'the ticket secret differs', ticket: 't1.wrong', by: 'receiverHost', status: 401 },
  {
    name: 'the ticket was made for another host',
    ticket: 't1.secret',
    by: 'stranger',
    status: 403,
  },
] as const)('it refuses a read of a set when $name, with a signed answer', async (row) => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const request = peer.buildRequest('/move/set/index', { ticket: row.ticket, by: peer[row.by] });

  const answer = await peer.respond(request);

  expect({ status: answer.status, isSigned: answer.headers.has('signature') }).toStrictEqual({
    status: row.status,
    isSigned: true,
  });
});

test('it refuses a read of a set when the send names a set that is not move/<ticketId>', async () => {
  const peer = await createSetPeer({
    readSetReader: (_ticket, receiverIssuer) =>
      Promise.resolve({
        ticketId: 't1',
        setName: 'move/other',
        issuer: receiverIssuer,
        expiresAtMs: Number.POSITIVE_INFINITY,
        phase: 'open',
        outcome: null,
      }),
  });

  await peer.publishSleep();

  const request = peer.buildRequest('/move/set/index', { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect({ status: answer.status, isSigned: answer.headers.has('signature') }).toStrictEqual({
    status: 403,
    isSigned: true,
  });
});

test('it answers a read of a blob outside the set with a signed 404', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const request = peer.buildRequest(`/move/set/blob/${'a'.repeat(64)}`, { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect({ status: answer.status, isSigned: answer.headers.has('signature') }).toStrictEqual({
    status: 404,
    isSigned: true,
  });
});

test('it answers a read of a blob that another artifact serves, outside the set, with a signed 404', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const other = await peer.source.createImage('imp-b', 'a disk outside the set', 'other');

  await peer.source.artifacts.waitForSeals([other.id], new AbortController().signal);

  const outside = await readPartDigest(peer.source.db, other.id, 'disk');

  const request = peer.buildRequest(`/move/set/blob/${outside.slice('sha256:'.length)}`, {
    ticket: peer.ticket,
  });

  const answer = await peer.respond(request);

  expect({ status: answer.status, isSigned: answer.headers.has('signature') }).toStrictEqual({
    status: 404,
    isSigned: true,
  });
});

test('it answers a replayed read of a set with a signed conflict', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const request = peer.buildRequest('/move/set/index', { ticket: peer.ticket });

  await peer.respond(request);

  const replay = await peer.respond(request);

  expect({ status: replay.status, isSigned: replay.headers.has('signature') }).toStrictEqual({
    status: 409,
    isSigned: true,
  });
});

test('it answers a read of a set after its send is a day old with a signed gone', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  const request = peer.buildRequest('/move/set/index', { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect({ status: answer.status, isSigned: answer.headers.has('signature') }).toStrictEqual({
    status: 410,
    isSigned: true,
  });
});

test('it answers a blob read with a signed 404 when the artifact lacks its part digests', async () => {
  const peer = await createSetPeer();
  const published = await peer.publishSleep();

  await seedMissingPartDigests(peer.source.db);

  const request = peer.buildRequest(`/move/set/blob/${published.memHex}`, { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect({ status: answer.status, isSigned: answer.headers.has('signature') }).toStrictEqual({
    status: 404,
    isSigned: true,
  });
});

test('it answers a read of a set whose index was released with a signed 404', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await peer.source.sets.releaseSet('move/t1');

  const request = peer.buildRequest('/move/set/index', { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect({ status: answer.status, isSigned: answer.headers.has('signature') }).toStrictEqual({
    status: 404,
    isSigned: true,
  });
});

test('it answers a blob read with a signed 404 after retention removed the artifact', async () => {
  const peer = await createSetPeer();
  const published = await peer.publishSleep();

  await peer.source.artifacts.releaseArtifact(published.sleep.id, { holder: 'set:move/t1' });
  await peer.source.retention.reconcile(peer.source.reconcilerContext);

  const request = peer.buildRequest(`/move/set/blob/${published.memHex}`, { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect({ status: answer.status, isSigned: answer.headers.has('signature') }).toStrictEqual({
    status: 404,
    isSigned: true,
  });
});

test('it serves a blob after the set holder is dropped and retention ran, while another hold keeps the artifact', async () => {
  const peer = await createSetPeer();
  const published = await peer.publishSleep();

  await peer.source.artifacts.holdArtifact(published.sleep.id, { holder: 'imp:imp-a' });
  await peer.source.artifacts.releaseArtifact(published.sleep.id, { holder: 'set:move/t1' });
  await peer.source.retention.reconcile(peer.source.reconcilerContext);

  const request = peer.buildRequest(`/move/set/blob/${published.memHex}`, { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect({ status: answer.status, body: await answer.text() }).toStrictEqual({
    status: 200,
    body: 'the memory',
  });
});

test('it answers a PUT to a set route with the not found of a route that does not exist', async () => {
  const peer = await createSetPeer();

  const request = peer.buildRequest('/move/set/index', { ticket: peer.ticket });

  const answer = await peer.respond(new Request(request.url, { method: 'PUT' }));

  expect(answer.status).toBe(404);
});

test('it moves a ticket to fetched once the receiver has read every blob of the set', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await peer.readSet();

  const ticket = await readSendTicket(peer.source.db, 't1');

  expect(ticket?.phase).toBe('fetched');
});

test('it keeps a ticket open when a blob read is cancelled before its end', async () => {
  const peer = await createSetPeer();
  const published = await peer.publishSleep();

  const request = peer.buildRequest(`/move/set/blob/${published.memHex}`, { ticket: peer.ticket });

  const answer = await peer.respond(request);

  await answer.body?.cancel();

  const ticket = await readSendTicket(peer.source.db, 't1');

  expect(ticket?.phase).toBe('open');
});

test('it answers an accept with moved and the committed phase, and marks the imp moved', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await peer.readSet();

  const accepted = await peer.post('accept');
  const imp = await readImpById(peer.source.db, peer.impId);

  expect(accepted).toStrictEqual({ status: 200, body: { outcome: 'moved', phase: 'committed' } });
  expect(imp?.moveState).toBe('moved');
});

test('it removes the imp and the set of the sender on done, and answers a second done the same', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await peer.readSet();
  await peer.post('accept');

  const done = await peer.post('done');
  const again = await peer.post('done');
  const imp = await readImpById(peer.source.db, peer.impId);
  const sets = await runSql(peer.source.db, 'SELECT name FROM set_indexes');

  expect({ done, again, imp, sets }).toStrictEqual({
    done: { status: 200, body: { outcome: 'moved', phase: 'committed' } },
    again: { status: 200, body: { outcome: 'moved', phase: 'committed' } },
    imp: undefined,
    sets: [],
  });
});

test('it answers an abort at open with aborted, releases the set and frees the imp', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const aborted = await peer.post('abort');
  const imp = await readImpById(peer.source.db, peer.impId);
  const sets = await runSql(peer.source.db, 'SELECT name FROM set_indexes');

  expect({ aborted, moveState: imp?.moveState, sets }).toStrictEqual({
    aborted: { status: 200, body: { outcome: 'aborted', phase: 'open' } },
    moveState: null,
    sets: [],
  });
});

test.each([
  {
    name: 'an accept at open',
    prepare: () => Promise.resolve(),
    call: 'accept',
  },
  {
    name: 'an ask at open',
    prepare: () => Promise.resolve(),
    call: 'ask',
  },
  {
    name: 'a done at open',
    prepare: () => Promise.resolve(),
    call: 'done',
  },
  {
    name: 'a done at fetched',
    prepare: (peer: Awaited<ReturnType<typeof createSetPeer>>) => peer.readSet(),
    call: 'done',
  },
  {
    name: 'an abort at committed',
    prepare: async (peer: Awaited<ReturnType<typeof createSetPeer>>) => {
      await peer.readSet();
      await peer.post('accept');
    },
    call: 'abort',
  },
  {
    name: 'an accept at committed',
    prepare: async (peer: Awaited<ReturnType<typeof createSetPeer>>) => {
      await peer.readSet();
      await peer.post('accept');
    },
    call: 'accept',
  },
  {
    name: 'an accept after an abort',
    prepare: async (peer: Awaited<ReturnType<typeof createSetPeer>>) => {
      await peer.post('abort');
    },
    call: 'accept',
  },
  {
    name: 'an abort after an abort',
    prepare: async (peer: Awaited<ReturnType<typeof createSetPeer>>) => {
      await peer.post('abort');
    },
    call: 'abort',
  },
])('it refuses $name with a signed FORBIDDEN', async (row) => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await row.prepare(peer);

  const answer = await peer.post(row.call);

  expect(answer).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
});

test('it answers a read of the set once the ticket is fetched, for a receiver that died before it saved its fetch', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await peer.readSet();

  const request = peer.buildRequest('/move/set/index', { ticket: peer.ticket });

  const answer = await peer.respond(request);

  expect(answer.status).toBe(200);
});

test.each(['accept', 'abort', 'ask', 'done'])(
  'it audits a send %s with the name and project of the imp its ticket names',
  async (call) => {
    const peer = await createSetPeer({ project: 'shop' });

    await peer.publishSleep();
    await peer.readSet();
    await peer.post('accept');

    const before = peer.audits.length;

    await peer.post(call);

    expect(peer.audits.slice(before).map((each) => each.call.imp)).toStrictEqual([
      { id: peer.impId, project: 'shop', name: peer.impId },
    ]);
  },
);

test('it answers an ask after an abort with aborted', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await peer.post('abort');

  const asked = await peer.post('ask');

  expect(asked).toStrictEqual({ status: 200, body: { outcome: 'aborted', phase: 'open' } });
});

test('it refuses a call from a host that the ticket was not made for', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const answer = await peer.post('abort', { by: peer.stranger });

  expect(answer).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
});

test('it refuses a call whose ticket secret is wrong', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const answer = await peer.post('abort', { ticket: 't1.wrong' });

  expect(answer).toMatchObject({ status: 401, body: { code: 'UNAUTHORIZED' } });
});

test('it answers a ticket id it holds no ticket for with the no-such-ticket reason in its body', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const answer = await peer.post('ask', { ticket: 'nosuchticket.secret' });

  expect(answer).toMatchObject({
    status: 401,
    body: { code: 'UNAUTHORIZED', data: { reason: 'no-such-ticket' } },
  });
});

test('it answers a wrong secret for a ticket it holds without the no-such-ticket reason', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const answer = await peer.post('ask', { ticket: `${peer.ticket.split('.')[0]}.wrong` });

  expect(answer).toMatchObject({ status: 401, body: { message: 'unknown move ticket' } });
  expect(answer.body).not.toHaveProperty('data');
});

test('it refuses a replayed call with a conflict', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const request = peer.buildRequest('/move/send/abort', { method: 'POST', ticket: peer.ticket });

  await peer.respond(request);

  const replayed = await peer.respond(request);

  expect(replayed.status).toBe(409);
});

test.each([
  { call: 'accept', status: 410 },
  { call: 'abort', status: 410 },
])('it refuses an $call after the ticket expired with GONE', async (row) => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await peer.readSet();

  peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  const answer = await peer.post(row.call, { atMs: peer.source.clock.now() });

  expect(answer.status).toBe(row.status);
});

test('it leaves the phase of an expired ticket alone when an accept is refused', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await peer.readSet();

  await runSql(peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");

  peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  await peer.post('accept', { atMs: peer.source.clock.now() });

  const ticket = await readSendTicket(peer.source.db, 't1');

  expect(ticket?.phase).toBe('open');
});

test('it still answers an ask and a done after the ticket expired', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await peer.readSet();
  await peer.post('accept');

  peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  const atMs = peer.source.clock.now();

  const asked = await peer.post('ask', { atMs });
  const done = await peer.post('done', { atMs });

  expect({ asked: asked.status, done: done.status }).toStrictEqual({ asked: 200, done: 200 });
});

test('it refuses a read of the set after the ticket expired with GONE', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  const request = peer.buildRequest('/move/set/index', {
    ticket: peer.ticket,
    atMs: peer.source.clock.now(),
  });

  const answer = await peer.respond(request);

  expect(answer.status).toBe(410);
});

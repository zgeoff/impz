import { expect, mock, onTestFinished, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { buildRefused } from '../../core/tables/refused';
import {
  MOVE_TICKET_HEADER,
  buildTicketHeader,
} from '../../features/moves/peers/build-ticket-header';
import { readPeerResponse } from '../../features/moves/peers/read-peer-response';
import { signPeerRequest } from '../../features/moves/peers/sign-peer-request';
import { buildContentDigest } from '../../features/moves/trust/build-content-digest';
import { buildPeerRanges } from '../../host-net/net/build-peer-ranges';
import { createSendTickets } from '../../imp-ops/moves/create-send-tickets';
import type { MovePeerCalls } from '../../imp-ops/moves/move-receiver';
import { MoveRequestError } from '../../imp-ops/moves/move-request-error';
import { NO_SUCH_TICKET_REASON } from '../../imp-ops/moves/no-such-ticket-reason';
import { readImpById } from '../../platform/db/list-imps';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import type { TrustedIssuerRecord } from '../../platform/db/read-trusted-issuer';
import { writePeerNonce } from '../../platform/db/write-peer-nonce';
import { isImpdError } from '../../platform/errors/impd-error';
import type { AuditedCall } from '../../services/access/audit/api-audit';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import {
  buildTrustedRecord,
  createStubPeerHost,
} from '../../test-utils/imp-ops/create-stub-peer-host';
import type { StubPeerHost } from '../../test-utils/imp-ops/create-stub-peer-host';
import { createTestMoveClaims } from '../../test-utils/imp-ops/create-test-move-claims';
import { createTestMoveFileHolds } from '../../test-utils/imp-ops/create-test-move-file-holds';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { createTestGrantCopies } from '../../test-utils/secrets/create-test-grant-copies';
import { readPartDigest } from '../../test-utils/vm/read-part-digest';
import { seedMissingPartDigests } from '../../test-utils/vm/seed-missing-part-digests';
import { createMovePeerHandler } from './create-move-peer-handler';

type RespondTicket = NonNullable<
  Parameters<typeof createMovePeerHandler>[0]['tickets']
>['respond'];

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

  const database = await createTestDatabase();

  const trustedByTarget: TrustedIssuerRecord[] = [];
  const trustedBySource: TrustedIssuerRecord[] = [];

  const source = await createStubPeerHost(trustedBySource);
  const target = await createStubPeerHost(trustedByTarget, () => NOW_MS);
  const third = await createStubPeerHost([]);

  trustedBySource.push(buildTrustedRecord(target, 'target'));
  trustedByTarget.push(buildTrustedRecord(source, 'source'), buildTrustedRecord(third, 'third'));

  const audits: { call: AuditedCall; failure: unknown }[] = [];

  const calls = {
    ranges: buildPeerRanges(null),
    readPeerUrl: () => Promise.resolve(TARGET_URL),
    claimNonce: mock((issuer: string, nonce: string, createdAtMs: number) =>
      writePeerNonce(database.db, { issuer, nonce, createdAtMs }, () => NOW_MS),
    ),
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
    claims: await createTestMoveClaims(database.db),
    fileHolds: createTestMoveFileHolds(database.db),
    grants: await createTestGrantCopies(database.db),
    db: database.db,
    signer: target.signer,
    imps: { destroyImp: () => Promise.reject(new Error('a peer step destroys no imp')) },
    releaseName: () => Promise.resolve(),
    now: () => NOW_MS,
  });

  const tickets = { respond: mock<RespondTicket>(() => Promise.resolve(null)) };

  const handler = createMovePeerHandler({
    tickets,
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
    readTrustEnd: () => ({ signal: new AbortController().signal, end: () => {} }),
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
    source,
    target,
    third,
    calls,
    tickets,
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

test('it answers a signed open call with an answer signed for that request', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({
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

  const response = await ctx.respond(request);

  await expect(
    readPeerResponse(
      { readIssuer: ctx.source.signer.readIssuer },
      {
        path: '/move/open',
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

test.each(['check', 'open', 'accept', 'done', 'drop'])(
  'it hands a signed %s about a ticket to the tickets, with who signed it',
  async (step) => {
    const ctx = await setupTest();

    ctx.tickets.respond.mockResolvedValue({ kind: 'heard' });

    const response = await ctx.respond(
      ctx.buildRequest({
        step,
        headers: { 'imp-move-ticket': '6f1d0f0e-5a57-4a53-9d0e-0d6a4d8f0a11' },
        body: '{"ticket":"6f1d0f0e-5a57-4a53-9d0e-0d6a4d8f0a11"}',
      }),
    );

    const body: unknown = await response.json();

    expect({ body, calls: ctx.tickets.respond.mock.calls }).toStrictEqual({
      body: { kind: 'heard' },
      calls: [
        [
          step,
          {
            issuer: ctx.source.issuer,
            keyX: expect.any(String),
            nonce: expect.any(String),
            createdAtMs: ctx.nowMs,
          },
          { ticket: '6f1d0f0e-5a57-4a53-9d0e-0d6a4d8f0a11' },
        ],
      ],
    });
  },
);

test('it answers a refused ticket call with the whole refusal, and records its code', async () => {
  const ctx = await setupTest();

  const refusal = buildRefused('NO_TICKET', 'this host has no such ticket');

  ctx.tickets.respond.mockResolvedValue(refusal);

  const response = await ctx.respond(ctx.buildRequest({ step: 'done', body: '{}' }));
  const body: unknown = await response.json();

  expect({ status: response.status, body, audits: ctx.audits }).toStrictEqual({
    status: 409,
    body: refusal,
    audits: [
      {
        call: {
          procedure: 'move.done',
          actor: { kind: 'host', display: 'source' },
          imp: null,
          startedAt: ctx.nowMs,
        },
        failure: expect.toSatisfy((failure) => isImpdError(failure, 'NO_TICKET')),
      },
    ],
  });
});

test.each([
  ['no body', undefined],
  ['a body that is not JSON', 'web'],
])('it refuses a ticket call with %s before the tickets hear of it', async (_label, body) => {
  const ctx = await setupTest();

  const response = await ctx.respond(
    ctx.buildRequest({ step: 'check', ...(body !== undefined && { body }) }),
  );

  expect({ status: response.status, calls: ctx.tickets.respond.mock.calls }).toStrictEqual({
    status: 400,
    calls: [],
  });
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
  const response = await ctx.respond(ctx.buildRequest({ step: 'open' }), address);
  const body: unknown = await response.json();

  expect(response.status).toBe(403);
  expect(response.headers.get('signature')).toBeNull();

  expect(body).toStrictEqual({
    defined: false,
    code: 'FORBIDDEN',
    message: 'moves come only over the tailnet',
    error: 'moves come only over the tailnet',
  });

  expect(ctx.calls.open).not.toHaveBeenCalled();
});

test('it refuses a request with no signature, unsigned, and opens no move', async () => {
  const ctx = await setupTest();

  const response = await ctx.respond(
    new Request(`${ctx.targetUrl}/move/open`, {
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

  expect(ctx.calls.open).not.toHaveBeenCalled();
});

test('it refuses a request that a key it does not trust signed, writes no nonce, and opens no move', async () => {
  const ctx = await setupTest();
  const stranger = await createStubPeerHost([]);
  const response = await ctx.respond(ctx.buildRequest({ step: 'open', by: stranger }));
  const rows = await ctx.countNonces();

  expect(response.status).toBe(401);
  expect(response.headers.get('signature')).toBeNull();
  expect(rows).toStrictEqual([{ count: 0 }]);
  expect(ctx.calls.open).not.toHaveBeenCalled();
});

test('it writes no nonce for 1000 requests of a host it does not trust', async () => {
  const ctx = await setupTest();
  const stranger = await createStubPeerHost([]);

  const answers = await Promise.all(
    Array.from({ length: 1000 }, () =>
      ctx.respond(ctx.buildRequest({ step: 'open', by: stranger })),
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
      new Request(request.url.replace('/open', '/send/ask'), {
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
  const response = await ctx.respond(row.change(ctx.buildRequest({ step: 'open' })));
  const rows = await ctx.countNonces();

  expect(response.status).toBe(401);
  expect(rows).toStrictEqual([{ count: 0 }]);
  expect(ctx.calls.open).not.toHaveBeenCalled();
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

test('it refuses a signature that leaves out a header the request carries', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({ step: 'open' });

  const headers = new Headers(request.headers);

  headers.set('content-digest', buildContentDigest(new Uint8Array([1])));

  const response = await ctx.respond(new Request(request.url, { method: 'POST', headers }));
  const body: unknown = await response.json();

  expect(response.status).toBe(401);

  expect(body).toMatchObject({
    message: 'the signature does not cover content-digest',
  });

  expect(ctx.calls.open).not.toHaveBeenCalled();
});

test.each(['open', 'send/done'])(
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
    expect(ctx.calls.open).not.toHaveBeenCalled();
  },
);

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
  const peer = await createSetPeer();

  await peer.publishSleep();

  const aborted = await peer.post('abort', { atMs: peer.source.clock.now() + row.offsetMs });

  expect(aborted.status).toBe(row.status);
});

test('it signs the answer of a refused call, with the status and the request it answers', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({ step: 'send/ask' });

  const response = await ctx.respond(request);

  expect(response.status).toBe(401);

  await expect(
    readPeerResponse(
      { readIssuer: ctx.source.signer.readIssuer },
      {
        path: '/move/send/ask',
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

  const answered = ctx.buildRequest({ step: 'send/ask' });
  const another = ctx.buildRequest({ step: 'send/ask' });

  const response = await ctx.respond(answered);

  await expect(
    readPeerResponse(
      { readIssuer: ctx.source.signer.readIssuer },
      {
        path: '/move/send/ask',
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

test('it refuses a body that its length says is over the body limit, before it reads it', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({
    step: 'open',
    headers: {
      'content-type': 'application/json',
      'content-length': String(64 * 1024 * 1024),
    },
    body: '{}',
  });

  const response = await ctx.respond(request);

  expect(response.status).toBe(413);
  expect(ctx.calls.open).not.toHaveBeenCalled();
});

test('it audits a refused call with its failure, the host that signed it and no imp', async () => {
  const ctx = await setupTest();

  await ctx.respond(ctx.buildRequest({ step: 'send/abort' }));

  expect(ctx.audits).toStrictEqual([
    {
      call: {
        procedure: 'move.send.abort',
        actor: { kind: 'host', display: 'source' },
        imp: null,
        startedAt: ctx.nowMs,
      },
      failure: new MoveRequestError('UNAUTHORIZED', 'no such move ticket', undefined, {
        reason: NO_SUCH_TICKET_REASON,
      }),
    },
  ]);
});

test('it audits an open call as the host that signed it, with no imp', async () => {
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
      }),
    }),
  );

  expect(ctx.audits).toStrictEqual([
    {
      call: {
        procedure: 'move.open',
        actor: { kind: 'host', display: 'source' },
        imp: null,
        startedAt: ctx.nowMs,
      },
      failure: null,
    },
  ]);
});

test('it answers a signed call to a step that does not exist with a signed 404, and writes no nonce', async () => {
  const ctx = await setupTest();

  const request = ctx.buildRequest({ step: 'nowhere' });

  const response = await ctx.respond(request);

  expect(response.status).toBe(404);

  await expect(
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

  const rewritten = new Request('https://proxy.example/move/open', {
    method: 'POST',
    headers: signed.headers,
    body: await signed.arrayBuffer(),
  });

  const response = await ctx.respond(rewritten);

  expect(response.status).toBe(200);
});

test.each([
  { row: 'a bare question mark', suffix: '?' },
  { row: 'a query', suffix: '?a=1' },
])('it takes a request signed for a URL with $row', async (row) => {
  const ctx = await setupTest();
  const response = await ctx.respond(ctx.buildRequest({ step: 'send/ask', suffix: row.suffix }));

  // the signature holds, so the refusal is the unknown ticket's
  expect(response.status).toBe(401);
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

test('it ends the open reads of a host that is no longer trusted', async () => {
  const issuers = new Map<string, string>();

  const cancelled: string[] = [];

  const peer = await createSetPeer({
    readSetReader: (ticket) =>
      Promise.resolve({
        ticketId: ticket.id,
        setName: `move/${ticket.id}`,
        issuer: issuers.get(ticket.id) ?? '',
        expiresAtMs: Number.POSITIVE_INFINITY,
        phase: 'open',
        outcome: null,
      }),
    reads: {
      readIndex: () => Promise.resolve(undefined),
      readBlob: (_name, digest) =>
        Promise.resolve({
          open: () =>
            new ReadableStream({
              start: (controller) => {
                controller.enqueue(new Uint8Array([42]));
              },
              cancel: () => {
                cancelled.push(digest[0] ?? '');
              },
            }),
        }),
    },
  });

  issuers.set('t1', peer.receiverHost.issuer);
  issuers.set('t2', peer.stranger.issuer);

  const first = await peer.respond(
    peer.buildRequest(`/move/set/blob/${'a'.repeat(64)}`, { ticket: peer.ticket }),
  );

  const second = await peer.respond(
    peer.buildRequest(`/move/set/blob/${'b'.repeat(64)}`, { ticket: peer.ticket }),
  );

  const other = await peer.respond(
    peer.buildRequest(`/move/set/blob/${'c'.repeat(64)}`, {
      ticket: 't2.secret',
      by: peer.stranger,
    }),
  );

  invariant(first.body && second.body && other.body);

  onTestFinished(async () => {
    await Promise.allSettled([first.body?.cancel(), second.body?.cancel(), other.body?.cancel()]);
  });

  await peer.untrust('receiver');

  expect(cancelled.toSorted()).toStrictEqual(['a', 'b']);

  await expect(first.arrayBuffer()).rejects.toThrow('trust ended');
  await expect(second.arrayBuffer()).rejects.toThrow('trust ended');

  const reader = other.body.getReader();

  await expect(reader.read()).resolves.toStrictEqual({
    done: false,
    value: new Uint8Array([42]),
  });

  reader.releaseLock();
});

test('it refuses the blob if trust ends while the handler is looking it up', async () => {
  const lookup = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const open = mock(() => new ReadableStream<Uint8Array>());

  const peer = await createSetPeer({
    reads: {
      readIndex: () => Promise.resolve(undefined),
      readBlob: async () => {
        lookup.resolve();

        await resume.promise;

        return { open };
      },
    },
  });

  await peer.openSend(peer.ticket);

  const request = peer.buildRequest(`/move/set/blob/${'a'.repeat(64)}`, {
    ticket: peer.ticket,
  });

  const answering = peer.respond(request);

  await lookup.promise;

  await peer.untrust('receiver');

  resume.resolve();

  const answer = await answering;

  expect({
    status: answer.status,
    isSigned: answer.headers.has('signature'),
    opens: open.mock.calls,
  }).toStrictEqual({ status: 401, isSigned: true, opens: [] });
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
      { id: peer.impId, project: 'shop', name: 'imp-a' },
    ]);
  },
);

test('it returns the recorded abort on a signed accept after a peer abort', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();
  await peer.post('abort');

  const answer = await peer.post('accept');

  expect(answer).toStrictEqual({ status: 200, body: { outcome: 'aborted', phase: 'open' } });
});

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

import { expect, test } from 'bun:test';
import { writeMoveTicket } from '../../platform/db/read-move-ticket';
import { ImpdError } from '../../platform/errors/impd-error';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import {
  buildTrustedRecord,
  createStubPeerHost,
} from '../../test-utils/imp-ops/create-stub-peer-host';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { openSetMove } from './open-set-move';
import type { OpenSetMoveDeps } from './open-set-move';

async function setupTest(overrides: Partial<OpenSetMoveDeps> = {}) {
  const NOW_MS = 1_800_000_000_000;

  const database = await createTestDatabase();

  const trusted: Parameters<typeof createStubPeerHost>[0] = [];

  const sender = await createStubPeerHost([], () => NOW_MS);

  trusted.push(buildTrustedRecord(sender, 'sender'));

  const deps: OpenSetMoveDeps = {
    db: database.db,
    imps: { requireFreeName: () => {} },
    diskBudget: { requireRoom: () => Promise.resolve() },
    storageKind: 'xfs',
    signer: {
      readIssuer: (issuer) =>
        Promise.resolve(trusted.find((record) => record.issuer === issuer) ?? null),
    },
    isEnabled: true,
    now: () => NOW_MS,
    ...overrides,
  };

  let nonceCount = 0;

  const open = (
    input: { name?: string; bytes?: number; diskBytes?: number } = {},
    nonce?: string,
  ) => {
    nonceCount += 1;

    return openSetMove(deps, {
      caller: { issuer: sender.issuer, keyX: sender.key.x },
      claim: { nonce: nonce ?? `nonce-${String(nonceCount)}`, createdAtMs: NOW_MS },
      input: {
        name: input.name ?? 'web',
        project: null,
        bytes: input.bytes ?? 4096,
        diskBytes: input.diskBytes ?? 4096,
      },
    });
  };

  return {
    nowMs: NOW_MS,
    db: database.db,
    sender,
    open,
    revokeSender: () => {
      trusted.length = 0;
    },
    readTickets: () => runSql(database.db, 'SELECT * FROM move_tickets'),
    readNonces: () => runSql(database.db, 'SELECT nonce FROM peer_nonces'),
  };
}

test('it mints a cold set ticket for a trusted sender, and answers the first-read deadline', async () => {
  const ctx = await setupTest();
  const reply = await ctx.open();

  const [id, secret] = reply.ticket.split('.');

  const tickets = await ctx.readTickets();

  expect({ reply, tickets }).toStrictEqual({
    reply: { ticket: `${id}.${secret}`, firstReadByMs: ctx.nowMs + 30 * 60 * 1000 },
    tickets: [
      expect.objectContaining({
        id,
        kind: 'set',
        set_secret: secret,
        secret_sha256: hashSecret(secret ?? '').toString('hex'),
        name: 'web',
        bytes: 4096,
        disk_bytes: 4096,
        imp_id: null,
        slot: null,
        peer_issuer: ctx.sender.issuer,
        project: null,
        stream_by: ctx.nowMs + 30 * 60 * 1000,
      }),
    ],
  });
});

test('it admits a sparse disk whose data fits the room though its length twice over does not', async () => {
  const ctx = await setupTest({
    diskBudget: {
      requireRoom: (bytes) =>
        bytes > 1_000_000 ? Promise.reject(new Error('no room')) : Promise.resolve(),
    },
  });

  await ctx.open({ bytes: 400_000, diskBytes: 32 * 1024 ** 3 });

  const tickets = await ctx.readTickets();

  expect(tickets).toStrictEqual([
    expect.objectContaining({ bytes: 400_000, disk_bytes: 32 * 1024 ** 3 }),
  ]);
});

test.each([
  ['xfs', 8192],
  ['zfs', 4096],
] as const)(
  'it asks for the room that a %s stream move holds for the same data',
  async (kind, wanted) => {
    const asked: number[] = [];

    const ctx = await setupTest({
      storageKind: kind,
      diskBudget: {
        requireRoom: (bytes) => {
          asked.push(bytes);

          return Promise.resolve();
        },
      },
    });

    await ctx.open({ bytes: 4096, diskBytes: 1024 ** 3 });

    expect(asked).toStrictEqual([wanted]);
  },
);

test('it refuses with a fixed text when the setting is off, and writes nothing', async () => {
  const ctx = await setupTest({ isEnabled: false });

  const opening = ctx.open();

  expect(opening).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'this host does not take moves over sets',
  });

  await Promise.allSettled([opening]);

  const tickets = await ctx.readTickets();
  const nonces = await ctx.readNonces();

  expect({ tickets, nonces }).toStrictEqual({ tickets: [], nonces: [] });
});

test('it refuses a nonce that it saw before, and mints one ticket', async () => {
  const ctx = await setupTest();

  await ctx.open({}, 'same');

  const opening = ctx.open({}, 'same');

  expect(opening).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([opening]);

  const tickets = await ctx.readTickets();

  expect(tickets).toHaveLength(1);
});

test('it mints no ticket and keeps no nonce when the signing key is gone before the insert', async () => {
  const ctx = await setupTest();

  ctx.revokeSender();

  const opening = ctx.open();

  expect(opening).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    message: 'the key that signed this request is not trusted',
  });

  await Promise.allSettled([opening]);

  const tickets = await ctx.readTickets();
  const nonces = await ctx.readNonces();

  expect({ tickets, nonces }).toStrictEqual({ tickets: [], nonces: [] });
});

test.each([
  {
    cause: 'a name in use',
    overrides: {
      imps: {
        requireFreeName: () => {
          throw new ImpdError('CONFLICT', { message: 'imp acme/web is here already' });
        },
      },
    },
    refusal: { code: 'CONFLICT', message: 'the name of this move is in use on this host' },
  },
  {
    cause: 'no room',
    overrides: {
      diskBudget: {
        requireRoom: () =>
          Promise.reject(
            new ImpdError('DISK_FULL', { message: 'needs 8192 bytes, 100 left on /data' }),
          ),
      },
    },
    refusal: { code: 'DISK_FULL', message: 'this host has no room for this move' },
  },
])('it refuses $cause with a fixed text that names no imp and no byte count', async (row) => {
  const ctx = await setupTest(row.overrides);

  const refusal: unknown = await ctx.open().then(
    () => null,
    (error: unknown) => error,
  );

  const tickets = await ctx.readTickets();

  expect({ refusal, tickets }).toStrictEqual({
    refusal: expect.objectContaining(row.refusal),
    tickets: [],
  });

  expect(`${String(refusal)} ${JSON.stringify(refusal)}`).not.toMatch(/acme|web|8192|100/u);
});

test('it refuses a ninth open ticket of one sender', async () => {
  const ctx = await setupTest();

  for (let count = 0; count < 8; count += 1) {
    await ctx.open();
  }

  const opening = ctx.open();

  expect(opening).rejects.toMatchObject({
    code: 'TOO_MANY_REQUESTS',
    message: 'this host holds too many open moves',
  });

  await Promise.allSettled([opening]);

  const tickets = await ctx.readTickets();

  expect(tickets).toHaveLength(8);
});

test('it refuses a thirty-third open ticket of the host, whoever sent the rest', async () => {
  const ctx = await setupTest();

  for (let index = 0; index < 32; index += 1) {
    await writeMoveTicket(
      ctx.db,
      buildMockMoveTicketRow({
        id: `other-${String(index)}`,
        kind: 'set',
        peer_issuer: `host:other${String(index)}`,
        stream_by: ctx.nowMs + 1000,
      }),
    );
  }

  const opening = ctx.open();

  expect(opening).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });

  await Promise.allSettled([opening]);

  const tickets = await ctx.readTickets();

  expect(tickets).toHaveLength(32);
});

test('it does not count a set ticket past its deadline against the limit', async () => {
  const ctx = await setupTest();

  for (let index = 0; index < 8; index += 1) {
    await writeMoveTicket(
      ctx.db,
      buildMockMoveTicketRow({
        id: `old-${String(index)}`,
        kind: 'set',
        peer_issuer: ctx.sender.issuer,
        stream_by: ctx.nowMs - 1,
      }),
    );
  }

  const reply = await ctx.open();

  expect(reply.firstReadByMs).toBe(ctx.nowMs + 30 * 60 * 1000);
});

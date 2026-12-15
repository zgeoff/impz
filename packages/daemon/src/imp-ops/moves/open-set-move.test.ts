import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { MoveOpen, WarmMove } from '@impz/api';
import { writeMoveTicket } from '../../platform/db/read-move-ticket';
import { ImpdError } from '../../platform/errors/impd-error';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { buildMockWarmHost } from '../../test-utils/imp-ops/build-mock-warm-host';
import { buildMockWarmMove } from '../../test-utils/imp-ops/build-mock-warm-move';
import {
  buildTrustedRecord,
  createStubPeerHost,
} from '../../test-utils/imp-ops/create-stub-peer-host';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import { openSetMove } from './open-set-move';
import type { OpenSetMoveDeps } from './open-set-move';

async function setupTest(overrides: Partial<OpenSetMoveDeps> = {}) {
  const driveSha256 = 'd'.repeat(64);
  const NOW_MS = 1_800_000_000_000;

  const database = await createTestDatabase();

  const dataDir = mkdtempSync('/var/tmp/open-set-move-');

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const host = buildMockWarmHost({ dataDir, subnet: '10.66.0.0/16', storage: 'xfs', slotCount: 8 });
  const trusted: Parameters<typeof createStubPeerHost>[0] = [];

  const sender = await createStubPeerHost([], () => NOW_MS);

  trusted.push(buildTrustedRecord(sender, 'sender'));

  const deps: OpenSetMoveDeps = {
    db: database.db,
    imps: { requireFreeName: () => {} },
    diskBudget: { checkRoom: () => Promise.resolve() },
    signer: {
      readIssuer: (issuer) =>
        Promise.resolve(trusted.find((record) => record.issuer === issuer) ?? null),
    },
    isEnabled: true,
    dataDir,
    readWarmHost: () => host,
    isMemoryReceivable: true,
    isStreamReceivable: false,
    now: () => NOW_MS,
    ...overrides,
  };

  let nonceCount = 0;

  const open = (
    input: Partial<
      Pick<
        MoveOpen,
        'name' | 'bytes' | 'diskBytes' | 'warm' | 'formats' | 'streamBytes' | 'checkpointBytes'
      >
    > = {},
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
        formats: input.formats ?? ['disk'],
        checkpoints: input.checkpointBytes === undefined ? 0 : 2,
        checkpointBytes: input.checkpointBytes ?? 0,
        maxCheckpointDiskBytes: input.checkpointBytes === undefined ? 0 : 4096,
        ...(input.streamBytes !== undefined && { streamBytes: input.streamBytes }),
        ...(input.warm !== undefined && { warm: input.warm }),
      },
    });
  };

  // the warm part of a sleeping imp whose snapshot this host can load
  const buildWarm = (
    options: { slot?: number; snapshot?: Partial<WarmMove['snapshot']> } = {},
  ): NonNullable<MoveOpen['warm']> => ({
    move: buildMockWarmMove({
      slot: options.slot ?? 3,
      egressMode: 'box',
      snapshot: {
        firecrackerVersion: host.firecrackerVersion,
        snapshotVersion: host.snapshotVersion,
        hostKernel: host.hostKernel,
        cpuModel: host.cpuModel,
        cpuFlags: host.cpuFlags,
        ipv6Prefix: null,
        ...options.snapshot,
      },
      host: {
        dataDir,
        storage: 'xfs',
        subnet: host.subnet,
        brokerPort: host.brokerPort,
        dns: host.dns,
      },
    }),
    vmstateBytes: 1000,
    memBytes: 8192,
    memDataBytes: 2000,
    systemDrive: { sha256: driveSha256, bytes: 5000 },
  });

  const placeDrive = () => {
    const path = buildSystemDrivePath(dataDir, driveSha256);

    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'drive');
  };

  return {
    nowMs: NOW_MS,
    db: database.db,
    sender,
    open,
    buildWarm,
    driveSha256,
    placeDrive,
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
    reply: {
      ticket: `${id}.${secret}`,
      firstReadByMs: ctx.nowMs + 30 * 60 * 1000,
      needsSystemDrive: false,
      format: 'disk',
    },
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
        warm: null,
        peer_issuer: ctx.sender.issuer,
        project: null,
        stream_by: ctx.nowMs + 30 * 60 * 1000,
        format: 'disk',
        stream_bytes: null,
      }),
    ],
  });
});

test('it picks the stream that a sender offers on a host that receives streams, and holds room for its bound', async () => {
  const asked: number[] = [];

  const ctx = await setupTest({
    isStreamReceivable: true,
    diskBudget: {
      checkRoom: (bytes) => {
        asked.push(bytes);

        return Promise.resolve();
      },
    },
  });

  const reply = await ctx.open({ formats: ['disk', 'zfs-stream'], streamBytes: 70_000_000 });
  const tickets = await ctx.readTickets();

  expect({ format: reply.format, asked, tickets }).toStrictEqual({
    format: 'zfs-stream',
    asked: [70_000_000],
    tickets: [
      expect.objectContaining({
        bytes: 70_000_000,
        format: 'zfs-stream',
        stream_bytes: 70_000_000,
      }),
    ],
  });
});

test('it picks the disk file on a host that receives no streams, though the sender offers one', async () => {
  const ctx = await setupTest();
  const reply = await ctx.open({ formats: ['disk', 'zfs-stream'], streamBytes: 70_000_000 });
  const tickets = await ctx.readTickets();

  expect({ format: reply.format, tickets }).toStrictEqual({
    format: 'disk',
    tickets: [expect.objectContaining({ bytes: 4096, format: 'disk', stream_bytes: null })],
  });
});

test('it refuses a move that offers only a stream on a host that receives none, and writes nothing', async () => {
  const ctx = await setupTest();

  const opened = ctx.open({ formats: ['zfs-stream'], streamBytes: 70_000_000 });

  expect(opened).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  await opened.catch(() => {});

  const tickets = await ctx.readTickets();

  expect(tickets).toStrictEqual([]);
});

test('it admits a sparse disk whose data fits the room though its length twice over does not', async () => {
  const ctx = await setupTest({
    diskBudget: {
      checkRoom: (bytes) =>
        bytes > 1_000_000 ? Promise.reject(new Error('no room')) : Promise.resolve(),
    },
  });

  await ctx.open({ bytes: 400_000, diskBytes: 32 * 1024 ** 3 });

  const tickets = await ctx.readTickets();

  expect(tickets).toStrictEqual([
    expect.objectContaining({ bytes: 400_000, disk_bytes: 32 * 1024 ** 3 }),
  ]);
});

test('it checks room for the data once, since the imp disk clones the fetched disk', async () => {
  const asked: number[] = [];

  const ctx = await setupTest({
    diskBudget: {
      checkRoom: (bytes) => {
        asked.push(bytes);

        return Promise.resolve();
      },
    },
  });

  await ctx.open({ bytes: 4096, diskBytes: 1024 ** 3 });

  expect(asked).toStrictEqual([4096]);
});

test('it refuses a move with room to fetch its checkpoints but not to replay them, and writes nothing', async () => {
  const ctx = await setupTest({
    diskBudget: {
      checkRoom: (bytes) =>
        bytes > 6 * 1024 ** 2 ? Promise.reject(new Error('no room')) : Promise.resolve(),
    },
  });

  const refusal: unknown = await ctx
    .open({ bytes: 1024 ** 2, checkpointBytes: 4 * 1024 ** 2 })
    .then(
      () => null,
      (error: unknown) => error,
    );

  const tickets = await ctx.readTickets();

  expect({ refusal, tickets }).toStrictEqual({
    refusal: expect.objectContaining({ code: 'DISK_FULL' }),
    tickets: [],
  });
});

test('it records the checkpoints of a move and counts their deltas twice in its bytes', async () => {
  const ctx = await setupTest();

  await ctx.open({ bytes: 1024 ** 2, checkpointBytes: 3 * 1024 ** 2 });

  const tickets = await ctx.readTickets();

  expect(tickets).toStrictEqual([
    expect.objectContaining({
      bytes: 7 * 1024 ** 2,
      checkpoints: 2,
      checkpoint_bytes: 3 * 1024 ** 2,
      max_checkpoint_disk_bytes: 4096,
    }),
  ]);
});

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
        checkRoom: () =>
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

test('it reserves the sender slot for a warm move, records what it approved, and asks for a drive it lacks', async () => {
  const ctx = await setupTest();

  const warm = ctx.buildWarm({ slot: 3 });

  const reply = await ctx.open({ bytes: 4096 + 3000, warm });
  const tickets = await ctx.readTickets();

  expect({ needsSystemDrive: reply.needsSystemDrive, tickets }).toStrictEqual({
    needsSystemDrive: true,
    tickets: [
      expect.objectContaining({
        slot: 3,
        bytes: 4096 + 3000 + 1_048_576,
        disk_bytes: 4096,
        warm: JSON.stringify({
          vmstateBytes: 1000,
          memBytes: 8192,
          driveSha256: ctx.driveSha256,
          driveBytes: 5000,
          isDriveNeeded: true,
        }),
      }),
    ],
  });
});

test('it asks for no drive that this host holds already, and counts none of it', async () => {
  const ctx = await setupTest();

  ctx.placeDrive();

  const reply = await ctx.open({ bytes: 7096, warm: ctx.buildWarm() });
  const tickets = await ctx.readTickets();

  expect({ needsSystemDrive: reply.needsSystemDrive, tickets }).toStrictEqual({
    needsSystemDrive: false,
    tickets: [expect.objectContaining({ bytes: 7096 })],
  });
});

test('it checks room for the drive that it asks for, beside the move', async () => {
  const asked: number[] = [];

  const ctx = await setupTest({
    diskBudget: {
      checkRoom: (bytes) => {
        asked.push(bytes);

        return Promise.resolve();
      },
    },
  });

  await ctx.open({ bytes: 7096, warm: ctx.buildWarm() });

  expect(asked).toStrictEqual([7096 + 1_048_576]);
});

test.each([
  {
    cause: 'a Firecracker version',
    snapshot: { firecrackerVersion: 'v0.0.1' },
    text: 'Firecracker version differs',
  },
  { cause: 'a host kernel', snapshot: { hostKernel: '0.0.1' }, text: 'host kernel differs' },
  {
    cause: 'a snapshot with an IPv6 prefix',
    snapshot: { ipv6Prefix: 'fd00::/64' },
    text: 'IPv6 address',
  },
])(
  'it refuses a warm move over $cause, with the check that failed, and writes no ticket',
  async (row) => {
    const ctx = await setupTest();

    const opening = ctx.open({ warm: ctx.buildWarm({ snapshot: row.snapshot }) });

    const refusal: unknown = await opening.then(
      () => null,
      (error: unknown) => error,
    );

    const tickets = await ctx.readTickets();

    const pattern = new RegExp(`${row.text}[\\s\\S]*impz move --stop moves it cold`, 'u');

    expect({ refusal, tickets }).toStrictEqual({
      refusal: expect.objectContaining({
        code: 'PRECONDITION_FAILED',
        data: { refusal: 'warm' },
        message: expect.stringMatching(pattern),
      }),
      tickets: [],
    });
  },
);

test('it refuses a warm move whose slot is past this host’s slots', async () => {
  const ctx = await setupTest();

  const opening = ctx.open({ warm: ctx.buildWarm({ slot: 8 }) });

  expect(opening).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.stringMatching(/slot 8 is past/u),
  });

  await Promise.allSettled([opening]);

  const tickets = await ctx.readTickets();

  expect(tickets).toStrictEqual([]);
});

test('it refuses a warm move whose slot another live ticket holds, and writes no ticket of its own', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({
      id: 'other',
      kind: 'set',
      slot: 3,
      peer_issuer: 'host:other',
      stream_by: ctx.nowMs + 1000,
    }),
  );

  const opening = ctx.open({ warm: ctx.buildWarm({ slot: 3 }) });

  expect(opening).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { refusal: 'warm' },
    message: expect.stringMatching(/slot 3.*is taken here/u),
  });

  await Promise.allSettled([opening]);

  const tickets = await ctx.readTickets();

  expect(tickets).toStrictEqual([expect.objectContaining({ id: 'other' })]);
});

test('it refuses a warm move on a host with no jail and namespace to restore the guest in', async () => {
  const ctx = await setupTest({ isMemoryReceivable: false });

  const opening = ctx.open({ warm: ctx.buildWarm() });

  expect(opening).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.stringMatching(/jail and a namespace/u),
  });

  await Promise.allSettled([opening]);

  const tickets = await ctx.readTickets();

  expect(tickets).toStrictEqual([]);
});

test.each([
  { cause: 'more memory data than its length', change: { memDataBytes: 9000 }, bytes: 20_000 },
  { cause: 'a byte count that cannot hold its memory data', change: {}, bytes: 2500 },
])('it refuses a warm move that declares $cause', async (row) => {
  const ctx = await setupTest();

  const warm = { ...ctx.buildWarm(), ...row.change };
  const opening = ctx.open({ bytes: row.bytes, warm });

  expect(opening).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', data: { refusal: 'warm' } });

  await Promise.allSettled([opening]);
});

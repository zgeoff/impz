import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createMoveClaims } from '../../impd/create-move-claims';
import { createImp, readImpById } from '../../platform/db/list-imps';
import { writeMoveTicket } from '../../platform/db/read-move-ticket';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImpClaim } from '../../test-utils/platform/seed-imp-claim';
import { openTableCore } from '../tables/open-table-core';
import { buildRefused, isRefused } from '../tables/refused';
import type { TableRows } from '../tables/table-rows';
import type { ImpID } from '../tables/types';
import { createTurns } from '../turns/create-turns';

async function setupTest() {
  const database = await createTestDatabase();

  const checkpointColumns = {
    checkpoints: {
      impID: 'imp_id',
      id: 'id',
      label: 'label',
      diskBytes: 'disk_bytes',
      sizeBytes: 'size_bytes',
      createdAtMs: 'created_at',
    },
  } as const;

  const columns = {
    move_send_tickets: {
      id: 'id',
      issuedAt: 'issued_at',
      expiresAt: 'expires_at',
      digest: 'secret_sha256',
      impID: 'imp_id',
      name: 'imp_name',
      project: 'imp_project',
      set: 'set_name',
      peer: 'peer_issuer',
      phase: 'phase',
      done: 'done_at',
      requested: 'done_requested_at',
    },
  } as const;

  const busy = new Set<string>();

  const core = await openTableCore(database.db, {
    requireLiveCredential,
    columns: { ...columns, ...checkpointColumns },
    existing: [],
    reservedLabels: ['held', 'admin--bay'],
    activity: { isBusy: (id) => busy.has(id), uses: () => ({ proxy: 1 }) },
  });

  const checkpoints = core.openTables<{ own: object; perImp: TableRows<typeof checkpointColumns> }>(
    {
      feature: 'checkpoints',
      own: {},
      perImp: { checkpoints: 'stays' },
    },
  );

  const tickets = core.openTables<{ own: TableRows<typeof columns>; perImp: object }>({
    feature: 'moves',
    own: { move_send_tickets: 'outlives' },
    perImp: {},
  });

  const moves = createMoveClaims({ ...core, mayMove: () => Promise.resolve(true) });

  return { ...database, core, checkpoints, tickets, moves, busy };
}

test('it checks the live imp without acquiring a turn or writing an event', async () => {
  const ctx = await setupTest();
  const record = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(record.id);

  ctx.busy.add(id);

  const before = await ctx.db.log.readHead();

  const proof = await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(
      trx,
      {
        id,
        by: (_trx, imp) => {
          const refusal =
            imp.isBusy && imp.uses['proxy'] === 1 ? null : buildRefused('DENIED', 'Denied.');

          return Promise.resolve(refusal);
        },
      },
      {},
    ),
  );

  invariant(!isRefused(proof));

  const after = await ctx.db.log.readHead();

  expect({ id: proof.id, after }).toStrictEqual({ id, after: before });
});

test('it honors a refusal from the current permission check', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);
  const refused = buildRefused('FORBIDDEN', 'Access ended.');

  const result = await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(trx, { id, by: () => Promise.resolve(refused) }, { httpPort: 8089 }),
  );

  expect(result).toBe(refused);

  const after = await readImpById(ctx.db, id);

  expect(after?.httpPort).toBe(imp.httpPort);
});

test('it refuses a policy change once the imp is claimed, and writes no row', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp({ moveState: 'sending' }));

  const id = toTagged<ImpID>(imp.id);

  const result = await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(trx, { id, by: 'impd' }, { httpPort: 8089 }),
  );

  expect(result).toMatchObject({ kind: 'refused', code: 'MOVING' });

  const after = await readImpById(ctx.db, id);

  expect(after?.httpPort).toBe(imp.httpPort);
});

test('it returns the stored claim refusal without changing the imp', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);

  await seedImpClaim(ctx, id);

  const result = await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(trx, { id, by: 'impd' }, { httpPort: 8089 }),
  );

  expect(result).toStrictEqual(buildRefused('MOVING', 'the imp is moving'));

  const after = await readImpById(ctx.db, id);

  expect(after?.httpPort).toBe(imp.httpPort);
});

test('it expires write proofs as a claim starts, changes token, and becomes removal-only', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);
  const turns = createTurns(() => {});
  const owner = ctx.core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const first = owner.buildToken('first');
  const refusal = buildRefused('MOVING', 'The owner holds this imp.', { retryAfterS: 20 });

  await turns.withImp(id, () =>
    turns.withRecord(imp, (held) =>
      ctx.core.transact(async (trx) => {
        const free = await ctx.core.imps.writeImp(trx, { id, by: 'impd' }, {});

        invariant(!isRefused(free));

        const claimed = await ctx.core.imps.claimImp(trx, held, 'impd', {
          token: first,
          ownerMay: 'keep',
          isHidden: false,
          refusal,
        });

        invariant(!isRefused(claimed));

        await expect(ctx.checkpoints.removeFor(trx, free, 'checkpoints', {})).rejects.toThrow(
          'proof',
        );

        const ask = { id, by: 'impd', token: first } as const;

        const removed = await ctx.core.imps.writeImp(trx, ask, {
          claim: { token: owner.buildToken('handed'), ownerMay: 'remove', isHidden: true, refusal },
        });

        invariant(!isRefused(removed));

        await expect(ctx.core.imps.writeImp(trx, claimed, {})).rejects.toThrow('proof');

        await expect(ctx.checkpoints.removeFor(trx, removed, 'checkpoints', {})).rejects.toThrow(
          'proof',
        );

        const stale = await ctx.core.imps.writeImp(trx, ask, {});

        expect(stale).toMatchObject({ code: 'CLAIM_CHANGED' });

        const end = await ctx.core.imps.writeImp(
          trx,
          { ...ask, token: owner.buildToken('handed') },
          { claim: null },
        );

        expect(end).toStrictEqual(refusal);
      }),
    ),
  );

  const [hidden] = await ctx.core.imps.listImps('all');
  const shown = await ctx.core.imps.listImps('shown');

  invariant(hidden);

  expect({ key: owner.readKey(hidden), shown, claim: hidden.claim }).toStrictEqual({
    key: 'handed',
    shown: [],
    claim: { ownerMay: 'remove', isHidden: true, refusal },
  });
});

test('it refuses a host label another imp owns', async () => {
  const ctx = await setupTest();
  const holder = await createImp(ctx.db, buildMockNewImp({ name: 'reed' }));
  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'bay', slot: 1, ip: '10.66.0.6' }));

  const id = toTagged<ImpID>(imp.id);

  const result = await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(trx, { id, by: 'impd' }, { name: 'reed' }),
  );

  expect(result).toStrictEqual({
    kind: 'refused',
    code: 'CONFLICT',
    message: 'This address is already in use. Choose another imp or service name.',
    data: { impIDs: [holder.id] },
  });
});

test('it leaves activity monotonic and silently writes the latest compatible lease time', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);

  const before = await ctx.db.log.readHead();

  const proof = await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(
      trx,
      { id, by: 'impd' },
      { lastActiveAtMs: 0, awakeUntilMs: Number.MAX_SAFE_INTEGER },
    ),
  );

  invariant(!isRefused(proof));

  const after = await ctx.db.log.readHead();

  expect({ lastActive: proof.lastActiveAtMs, until: proof.awakeUntilMs, after }).toStrictEqual({
    lastActive: imp.lastActiveAt.getTime(),
    until: 8_640_000_000_000_000,
    after: before,
  });
});

test('it refuses a proof for a legacy receiving imp when the ticket names another imp', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp({ moveState: 'receiving' }));

  const ticket = buildMockMoveTicketRow({ id: 'incoming', kind: 'set', imp_id: 'another-imp' });

  await writeMoveTicket(ctx.db, ticket);

  const id = toTagged<ImpID>(imp.id);

  const ask = {
    id,
    by: 'impd',
    token: ctx.moves.buildToken(`arriving/${ticket.id}`),
  } as const;

  const result = await ctx.core.transact((trx) => ctx.core.imps.writeImp(trx, ask, {}));

  expect(result).toMatchObject({ code: 'CLAIM_CHANGED' });
});

test('it expires a receiving proof before a pending write can cross claim release', async () => {
  const ctx = await setupTest();

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ moveState: 'receiving', moveTicketId: 'incoming' }),
  );

  const id = toTagged<ImpID>(imp.id);

  const ask = {
    id,
    by: 'impd',
    token: ctx.moves.buildToken('arriving/incoming'),
  } as const;

  const result = await ctx.core.transact(async (trx) => {
    const proof = await ctx.core.imps.writeImp(trx, ask, {});

    invariant(!isRefused(proof));

    const release = ctx.core.imps.writeImp(trx, ask, { claim: null });
    const stale = ctx.checkpoints.removeFor(trx, proof, 'checkpoints', {});

    const freed = await release;

    invariant(!isRefused(freed));

    await expect(stale).rejects.toThrow('proof');

    await ctx.checkpoints.putFor(trx, freed, 'checkpoints', {
      id: 'first',
      label: 'queue',
      diskBytes: 24,
      sizeBytes: 15,
      createdAtMs: 5,
    });

    return ctx.core.imps.writeImp(trx, ask, {});
  });

  expect(result).toMatchObject({ code: 'CLAIM_ENDED' });

  const rows = await ctx.checkpoints.select().from('checkpoints').list();

  expect(rows).toStrictEqual([]);
});

test('it expires both proofs after handing an imp over, before any further SQL', async () => {
  const ctx = await setupTest();

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ moveState: 'sending', moveTicketId: 'handover' }),
  );

  const id = toTagged<ImpID>(imp.id);

  const ask = {
    id,
    by: 'impd',
    token: ctx.moves.buildToken('leaving/handover'),
  } as const;

  await ctx.core.transact((trx) =>
    ctx.tickets.put(trx, 'move_send_tickets', {
      id: 'handover',
      impID: id,
      digest: 'abc',
      name: imp.name,
      project: null,
      set: 'bundle',
      peer: 'remote',
      phase: 'fetched',
      issuedAt: 1,
      expiresAt: 20,
      done: null,
      requested: null,
    }),
  );

  const result = await ctx.core.transact(async (trx) => {
    const proof = await ctx.core.imps.writeImp(trx, ask, {});

    invariant(!isRefused(proof));

    const moved = await ctx.core.imps.writeImp(trx, ask, {
      claim: ctx.moves.buildClaim('gone/handover', imp),
    });

    invariant(!isRefused(moved));

    const row = { id: 'first', diskBytes: 24, label: 'once', sizeBytes: null, createdAtMs: 5 };
    const log = buildStatementLog(ctx.db);

    await expect(ctx.checkpoints.putFor(trx, proof, 'checkpoints', row)).rejects.toThrow('proof');
    await expect(ctx.checkpoints.putFor(trx, moved, 'checkpoints', row)).rejects.toThrow('proof');
    await expect(ctx.core.imps.writeImp(trx, proof, {})).rejects.toThrow('proof');
    await expect(ctx.core.imps.writeImp(trx, moved, {})).rejects.toThrow('proof');

    expect(log.statements).toStrictEqual([]);

    const changed = await ctx.core.imps.writeImp(trx, ask, {});

    return { changed };
  });

  expect(result).toMatchObject({ changed: { code: 'CLAIM_CHANGED' } });

  const next = await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(trx, { id, by: 'impd' }, {}),
  );

  expect(next).toMatchObject({ code: 'MOVED' });
});

test('it rejects an extra state field hidden behind an allowed setting', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);
  const change = { name: 'after', state: 'running' };
  const hidden: { name: string } = change;

  await expect(
    ctx.core.transact((trx) => ctx.core.imps.writeImp(trx, { id, by: 'impd' }, hidden)),
  ).rejects.toThrow('setting');
});

test('it checks the request as supplied even if its authorizer disappears', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);
  const denied = buildRefused('FORBIDDEN', 'Permission expired.');
  const ask = { id, by: () => Promise.resolve(denied) };

  const result = await ctx.core.transact((trx) => {
    const pending = ctx.core.imps.writeImp(trx, ask, { httpPort: 8022 });

    Reflect.deleteProperty(ask, 'by');

    return pending;
  });

  expect(result).toBe(denied);
});

test('it binds the proof ID to the row even when a permission check edits its argument', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);

  const result = await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(
      trx,
      {
        id,
        by: (_trx, view) => {
          Reflect.set(view, 'id', 'unrelated');

          return Promise.resolve(null);
        },
      },
      {},
    ),
  );

  invariant(!isRefused(result));

  expect(result.id).toBe(id);
});

test('it refuses a rename to a reserved host label', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'bay' }));

  const id = toTagged<ImpID>(imp.id);

  const result = await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(trx, { id, by: 'impd' }, { name: 'held' }),
  );

  expect(result).toMatchObject({ code: 'NAME_RESERVED' });
});

test('it refuses an address that takes a reserved host label', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'bay' }));

  const id = toTagged<ImpID>(imp.id);

  const result = await ctx.core.transact(async (trx) => {
    const proof = await ctx.core.imps.writeImp(trx, { id, by: 'impd' }, {});

    invariant(!isRefused(proof));

    return ctx.core.writeServicePorts(trx, proof, { admin: 8080 });
  });

  expect(result).toMatchObject({ code: 'NAME_RESERVED' });
});

test('it rolls back the settings and both events even if a caller catches a failed event append', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'before' }));

  const id = toTagged<ImpID>(imp.id);

  const head = await ctx.db.log.readHead();

  ctx.db.sqlite.run(
    "CREATE TRIGGER break_event BEFORE INSERT ON events WHEN new.kind='core.event' BEGIN SELECT RAISE(ABORT,'event failed'); END",
  );

  await expect(
    ctx.core.transact(async (trx) => {
      await expect(
        ctx.core.imps.writeImp(trx, { id, by: 'impd' }, { name: 'after' }),
      ).rejects.toThrow('event failed');

      return null;
    }),
  ).rejects.toThrow('event failed');

  const saved = await readImpById(ctx.db, id);
  const end = await ctx.db.log.readHead();

  expect({ name: saved?.name, end }).toStrictEqual({ name: 'before', end: head });
});

test('it expires a sending proof when replacing the claim as the ticket changes', async () => {
  const ctx = await setupTest();

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ moveState: 'sending', moveTicketId: 'first' }),
  );

  const id = toTagged<ImpID>(imp.id);
  const ask = { id, by: 'impd', token: ctx.moves.buildToken('leaving/first') } as const;

  const original = {
    id: 'first',
    impID: id,
    digest: 'abc',
    name: imp.name,
    project: null,
    set: 'bundle',
    peer: 'remote',
    phase: 'fetched',
    issuedAt: 1,
    expiresAt: 20,
    done: null,
    requested: null,
  } as const;

  await ctx.core.transact((trx) => ctx.tickets.put(trx, 'move_send_tickets', original));

  await ctx.core.transact(async (trx) => {
    const proof = await ctx.core.imps.writeImp(trx, ask, {});

    invariant(!isRefused(proof));

    await ctx.tickets.remove(trx, 'move_send_tickets', { id: 'first' });
    await ctx.tickets.put(trx, 'move_send_tickets', { ...original, id: 'second' });

    const replaced = await ctx.core.imps.writeImp(trx, ask, {
      claim: ctx.moves.buildClaim('leaving/second', imp),
    });

    invariant(!isRefused(replaced));

    const log = buildStatementLog(ctx.db);

    await expect(ctx.checkpoints.removeFor(trx, proof, 'checkpoints', {})).rejects.toThrow('proof');
    await expect(ctx.core.imps.writeImp(trx, proof, {})).rejects.toThrow('proof');

    expect(log.statements).toStrictEqual([]);

    const stale = await ctx.core.imps.writeImp(trx, ask, {});

    const current = await ctx.core.imps.writeImp(
      trx,
      { ...ask, token: ctx.moves.buildToken('leaving/second') },
      {},
    );

    expect(stale).toMatchObject({ code: 'CLAIM_CHANGED' });
    expect(isRefused(current)).toBe(false);
  });
});

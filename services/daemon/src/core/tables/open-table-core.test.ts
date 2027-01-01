import { expect, test } from 'bun:test';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { peek } from 'bun';
import invariant from 'tiny-invariant';
import { createImp } from '../../platform/db/list-imps';
import { readTableLayout } from '../../platform/db/read-table-layout';
import {
  publishJoined,
  withImpSavepoint,
  withImpTransaction,
} from '../../platform/db/with-imp-transaction';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import type { WritableImp } from '../write-imp/imp';
import { openTableCore } from './open-table-core';
import { buildRefused, isRefused } from './refused';
import type { TableRows } from './table-rows';
import type { ImpID, Trx } from './types';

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
    ...checkpointColumns,
    networks: { id: 'id', name: 'name', createdAtMs: 'created_at' },
    network_members: { network: 'network_id', impID: 'imp_id' },
  } as const;

  const layout = await readTableLayout(database.db, 'imps');

  const existing = [...layout.keys()].filter((name) => !Object.hasOwn(columns, name));

  const core = await openTableCore(database.db, {
    requireLiveCredential,
    columns,
    existing,
    reservedLabels: ['held', 'bay-admin'],
    activity: { isBusy: () => false, uses: () => ({}) },
  });

  type Rows = TableRows<typeof columns>;

  const tables = core.openTables<
    { own: Pick<Rows, 'networks'>; perImp: Pick<Rows, 'network_members'> },
    'network_members'
  >({
    feature: 'networks',
    own: { networks: true },
    perImp: { network_members: 'right' },
  });

  const checkpoints = core.openTables<{ own: object; perImp: TableRows<typeof checkpointColumns> }>(
    {
      feature: 'checkpoints',
      own: {},
      perImp: { checkpoints: 'stays' },
    },
  );

  core.requireOwners(new Set(['checkpoints', 'networks']));

  return { ...database, core, tables, checkpoints, checkpointColumns };
}

test('it projects logical checkpoint fields from the migrated database', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);

  await ctx.core.transact(async (trx) => {
    const proof = await ctx.core.imps.writeImp(trx, { id, by: 'impd' }, {});

    invariant(!isRefused(proof));

    await ctx.checkpoints.putFor(trx, proof, 'checkpoints', {
      id: 'first',
      diskBytes: 24,
      label: 'initial',
      createdAtMs: 7,
      sizeBytes: 12,
    });

    await ctx.checkpoints.putFor(trx, proof, 'checkpoints', {
      id: 'first',
      diskBytes: 24,
      label: 'replaced',
      createdAtMs: 9,
      sizeBytes: null,
    });
  });

  const rows = await ctx.checkpoints
    .select()
    .from('checkpoints')
    .where('sizeBytes', '=', null)
    .whereIn('id', ['first'])
    .where('createdAtMs', '>=', 9)
    .orderBy('label', 'desc')
    .limit(1)
    .list();

  expect(rows).toStrictEqual([
    {
      impID: id,
      id: 'first',
      diskBytes: 24,
      label: 'replaced',
      createdAtMs: 9,
      sizeBytes: null,
    },
  ]);
});

test('it lists the rows past the ones a limit skips, up to its count', async () => {
  const ctx = await setupTest();

  await ctx.core.transact(async (trx) => {
    for (const createdAtMs of [1, 2, 3, 4, 5]) {
      const id = `link-${String(createdAtMs)}`;

      await ctx.tables.put(trx, 'networks', { id, name: id, createdAtMs });
    }
  });

  const rows = await ctx.tables
    .select()
    .from('networks')
    .orderBy('createdAtMs', 'desc')
    .limit(2, 1)
    .list();

  expect(rows).toStrictEqual([
    { id: 'link-4', name: 'link-4', createdAtMs: 4 },
    { id: 'link-3', name: 'link-3', createdAtMs: 3 },
  ]);
});

test('it wakes the readers of the event log when a feature changes a row of its state', async () => {
  const ctx = await setupTest();

  const change = ctx.db.log.changes.next(new AbortController().signal);

  await ctx.core.transact((trx) =>
    ctx.tables.put(trx, 'networks', { id: 'link', name: 'private', createdAtMs: 9 }),
  );

  expect(peek.status(change)).toBe('fulfilled');
});

test('it scopes empty revocation to exactly one imp even after a claim', async () => {
  const ctx = await setupTest();
  const first = await createImp(ctx.db, buildMockNewImp());
  const second = await createImp(ctx.db, buildMockNewImp({ slot: 1, ip: '10.66.0.6' }));

  const id = toTagged<ImpID>(first.id);
  const other = toTagged<ImpID>(second.id);

  await ctx.core.transact(async (trx) => {
    await ctx.tables.put(trx, 'networks', { id: 'link', name: 'private', createdAtMs: 9 });

    const proof = await ctx.core.imps.writeImp(trx, { id, by: 'impd' }, {});
    const another = await ctx.core.imps.writeImp(trx, { id: other, by: 'impd' }, {});

    invariant(!isRefused(proof) && !isRefused(another));

    await ctx.tables.putFor(trx, proof, 'network_members', { network: 'link' });
    await ctx.tables.putFor(trx, another, 'network_members', { network: 'link' });
  });

  await updateImpMove(ctx.db, id, 'sending');

  await ctx.core.transact((trx) => ctx.tables.revokeFor(trx, id, 'network_members', {}));

  const members = await ctx.tables.select().from('network_members').list();

  expect(members).toStrictEqual([{ impID: other, network: 'link' }]);
});

test('it rolls back a refusal after writing multiple rows and an event', async () => {
  const ctx = await setupTest();
  const before = await ctx.core.events.read(null, 0);

  invariant(!isRefused(before));

  const refused = buildRefused('DENIED', 'No membership.');
  const calls: string[] = [];

  const end = ctx.core.events.follow(() => {
    calls.push('event');
  });

  const result = await ctx.core.transact(async (trx) => {
    await ctx.tables.put(trx, 'networks', { id: 'new', name: 'blue', createdAtMs: 7 });
    await ctx.core.events.append(trx, { kind: 'changed', impID: null, body: null });

    return refused;
  });

  end();

  expect(result).toBe(refused);

  const networks = await ctx.tables.select().from('networks').list();

  expect(networks).toStrictEqual([]);

  const events = await ctx.core.events.read(before.next, 10);

  expect(events).toStrictEqual(before);
  expect(calls).toStrictEqual([]);
});

test('it rolls back a thrown error', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.core.transact(async (trx) => {
      await ctx.tables.put(trx, 'networks', { id: 'new', name: 'blue', createdAtMs: 7 });

      throw new Error('failure');
    }),
  ).rejects.toThrow('failure');

  const networks = await ctx.tables.select().from('networks').list();

  expect(networks).toStrictEqual([]);
});

test('it reads and removes its own rows inside a transaction', async () => {
  const ctx = await setupTest();

  const remaining = await ctx.core.transact(async (trx) => {
    await ctx.tables.put(trx, 'networks', { id: 'new', name: 'blue', createdAtMs: 7 });
    await ctx.tables.put(trx, 'networks', { id: 'next', name: 'purple', createdAtMs: 8 });
    await ctx.tables.remove(trx, 'networks', { createdAtMs: 7 });

    return ctx.tables.select(trx).from('networks').list();
  });

  expect(remaining).toStrictEqual([{ id: 'next', name: 'purple', createdAtMs: 8 }]);
});

test('it refuses a query built outside the transaction and executed inside', async () => {
  const ctx = await setupTest();

  const query = ctx.tables.select().from('networks');

  await expect(ctx.core.transact(() => query.list())).rejects.toThrow('would wait');
});

test('it refuses a query after its transaction committed', async () => {
  const ctx = await setupTest();

  const query = await ctx.core.transact((trx) =>
    Promise.resolve(ctx.tables.select(trx).from('networks')),
  );

  invariant(!isRefused(query));

  await expect(query.list()).rejects.toThrow('outside');
});

test.each(['impID', 'imp_id', 'unrelated'])(
  'it rejects a hidden %s on every scoped path before SQL',
  async (key) => {
    const ctx = await setupTest();
    const record = await createImp(ctx.db, buildMockNewImp());

    const id = toTagged<ImpID>(record.id);
    const input = { network: 'n', [key]: id };
    const hidden: { network: string } = input;

    await ctx.core.transact(async (trx) => {
      const proof = await ctx.core.imps.writeImp(trx, { id, by: 'impd' }, {});

      invariant(!isRefused(proof));

      const log = buildStatementLog(ctx.db);

      await expect(ctx.tables.putFor(trx, proof, 'network_members', hidden)).rejects.toThrow();
      await expect(ctx.tables.removeFor(trx, proof, 'network_members', hidden)).rejects.toThrow();
      await expect(ctx.tables.revokeFor(trx, id, 'network_members', hidden)).rejects.toThrow();

      expect(log.statements).toStrictEqual([]);
    });
  },
);

test('it rejects a copied proof and a changed ID before SQL', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);

  await ctx.core.transact(async (trx) => {
    const proof = await ctx.core.imps.writeImp(trx, { id, by: 'impd' }, {});

    invariant(!isRefused(proof));

    const log = buildStatementLog(ctx.db);

    await expect(ctx.tables.removeFor(trx, { ...proof }, 'network_members', {})).rejects.toThrow(
      'proof',
    );

    Reflect.set(proof, 'id', 'changed');

    await expect(ctx.core.imps.writeImp(trx, proof, {})).rejects.toThrow('proof');

    expect(log.statements).toStrictEqual([]);
  });
});

test.each([
  {
    end: 'committed',
    finish: () => Promise.resolve(),
    settled: { end: 'fulfilled', networks: 1 } as const,
  },
  {
    end: 'rolled back',
    finish: () => Promise.reject(new Error('the write rolls back')),
    settled: { end: 'rejected', networks: 0 } as const,
  },
])(
  'it rejects the proof of a transaction that $end before SQL, in it and in another transaction',
  async (row) => {
    const ctx = await setupTest();
    const imp = await createImp(ctx.db, buildMockNewImp());

    const id = toTagged<ImpID>(imp.id);
    const ended = Promise.withResolvers<{ trx: Trx; proof: WritableImp }>();

    const end = await toSettledResult(
      ctx.core.transact(async (trx) => {
        const proof = await ctx.core.imps.writeImp(trx, { id, by: 'impd' }, {});

        invariant(!isRefused(proof));

        await ctx.tables.put(trx, 'networks', { id: 'link', name: 'private', createdAtMs: 9 });

        ended.resolve({ trx, proof });

        await row.finish();
      }),
    );

    const last = await ended.promise;
    const networks = await ctx.tables.select().from('networks').list();

    expect({ end: end.status, networks: networks.length }).toStrictEqual(row.settled);

    await ctx.core.transact(async (current) => {
      const log = buildStatementLog(ctx.db);

      await expect(
        ctx.tables.putFor(current, last.proof, 'network_members', { network: 'link' }),
      ).rejects.toThrow('proof');

      await expect(
        ctx.tables.removeFor(current, last.proof, 'network_members', {}),
      ).rejects.toThrow('proof');

      await expect(ctx.core.imps.writeImp(current, last.proof, {})).rejects.toThrow('proof');

      expect(log.statements).toStrictEqual([]);
    });

    const log = buildStatementLog(ctx.db);

    await expect(
      ctx.tables.putFor(last.trx, last.proof, 'network_members', { network: 'link' }),
    ).rejects.toThrow('outside');

    await expect(ctx.tables.removeFor(last.trx, last.proof, 'network_members', {})).rejects.toThrow(
      'outside',
    );

    await expect(ctx.core.imps.writeImp(last.trx, last.proof, {})).rejects.toThrow('outside');

    // the event feed may read the log of the commit before it
    expect(log.statements.filter((sql) => !sql.includes('event_log'))).toStrictEqual([]);
  },
);

test('it refuses a revocation on a stays table even when the runtime caller has no type', async () => {
  const ctx = await setupTest();

  await ctx.core.transact(async (trx) => {
    const log = buildStatementLog(ctx.db);

    const attempt: unknown = Reflect.apply(ctx.checkpoints.revokeFor, null, [
      trx,
      'forged',
      'checkpoints',
      {},
    ]);

    await expect(attempt).rejects.toThrow('revocation');

    expect(log.statements).toStrictEqual([]);
  });
});

test('it rejects an inherited filter before issuing a broader delete', async () => {
  const ctx = await setupTest();

  const id = toTagged<ImpID>('reef');
  const inherited = {};

  Object.setPrototypeOf(inherited, { network: 'coast' });

  await ctx.core.transact(async (trx) => {
    const statements = buildStatementLog(ctx.db);

    await expect(ctx.tables.revokeFor(trx, id, 'network_members', inherited)).rejects.toThrow(
      'plain row',
    );

    expect(statements.statements).toStrictEqual([]);
  });
});

test('it refuses to reclassify a scoped table by mutating the original registration', async () => {
  const ctx = await setupTest();

  const rules: { checkpoints: 'stays' } = { checkpoints: 'stays' };

  const core = await openTableCore(ctx.db, {
    requireLiveCredential,
    columns: ctx.checkpointColumns,
    existing: [],
    reservedLabels: [],
    activity: { isBusy: () => false, uses: () => ({}) },
  });

  const tables = core.openTables<{ own: object; perImp: TableRows<typeof ctx.checkpointColumns> }>({
    feature: 'checkpoints',
    own: {},
    perImp: rules,
  });

  Reflect.set(rules, 'checkpoints', 'right');

  await core.transact(async (trx) => {
    const invocation: unknown = Reflect.apply(tables.revokeFor, null, [
      trx,
      'bad',
      'checkpoints',
      {},
    ]);

    await expect(invocation).rejects.toThrow('revocation');
  });
});

test('it reads a setting inside the transaction that wrote it', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp({ httpPort: 8001 }));

  const id = toTagged<ImpID>(imp.id);

  const port = await ctx.core.transact(async (trx) => {
    await ctx.core.imps.writeImp(trx, { id, by: 'impd' }, { httpPort: 8002 });

    const current = await ctx.core.imps.readImp(id, trx);

    return current?.httpPort;
  });

  expect(port).toBe(8002);
});

test('it reads a claimed imp without granting a proof or disclosing the token', async () => {
  const ctx = await setupTest();

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ moveState: 'receiving', moveTicketId: 'issued' }),
  );

  const id = toTagged<ImpID>(imp.id);

  await ctx.core.transact(async (trx) => {
    const current = await ctx.core.imps.readImp(id, trx);

    invariant(current?.claim);

    expect(current.claim).not.toHaveProperty('token');

    const attempt: unknown = Reflect.apply(ctx.tables.removeFor, null, [
      trx,
      current,
      'network_members',
      {},
    ]);

    await expect(attempt).rejects.toThrow('proof');
  });
});

test('it refuses a transaction-bound imp read after the callback returns', async () => {
  const ctx = await setupTest();

  const id = toTagged<ImpID>('forgotten');

  const captured = await ctx.core.transact((trx) => Promise.resolve(trx));

  invariant(!isRefused(captured));

  await expect(ctx.core.imps.readImp(id, captured)).rejects.toThrow('outside');
});

test('it rolls back a joined refusal while the caller keeps its other rows', async () => {
  const ctx = await setupTest();
  const before = await ctx.core.events.read(null, 0);

  invariant(!isRefused(before));

  const calls: string[] = [];

  const end = ctx.core.events.follow(() => {
    calls.push('event');
  });

  const refusal = buildRefused('DENIED', 'No membership.');

  await withImpTransaction(ctx.db, async (trx) => {
    await withImpSavepoint(trx, async (joined) => {
      await ctx.core.transact(
        (inner) => ctx.tables.put(inner, 'networks', { id: 'left', name: 'red', createdAtMs: 1 }),
        joined,
      );

      const result = await ctx.core.transact(async (inner) => {
        await ctx.tables.put(inner, 'networks', { id: 'middle', name: 'blue', createdAtMs: 2 });
        await ctx.core.events.append(inner, { kind: 'blocked', impID: null, body: null });

        return refusal;
      }, joined);

      expect(result).toBe(refusal);

      await ctx.core.transact(
        (inner) =>
          ctx.tables.put(inner, 'networks', { id: 'right', name: 'green', createdAtMs: 3 }),
        joined,
      );
    });
  });

  end();

  const rows = await ctx.tables.select().from('networks').orderBy('id', 'asc').list();
  const events = await ctx.core.events.read(before.next, 10);

  expect(rows.map((row) => row.id)).toStrictEqual(['left', 'right']);
  expect(events).toStrictEqual(before);
  expect(calls).toStrictEqual([]);
});

test('it discards notifications and logs from a failed hook after its joined transaction succeeds', async () => {
  const ctx = await setupTest();
  const before = await ctx.core.events.read(null, 0);

  invariant(!isRefused(before));

  const calls: string[] = [];

  const end = ctx.core.events.follow(() => {
    calls.push('event');
  });

  const log = () => {
    calls.push('kept');
  };

  await withImpTransaction(ctx.db, async (trx) => {
    await withImpSavepoint(trx, (joined) => {
      publishJoined(joined, log);

      return Promise.resolve();
    });

    const failed = withImpSavepoint(trx, async (joined) => {
      await ctx.core.transact(
        (inner) => ctx.core.events.append(inner, { kind: 'partial', impID: null, body: null }),
        joined,
      );

      publishJoined(joined, log);

      publishJoined(joined, () => {
        calls.push('discarded');
      });

      throw new Error('hook failed');
    });

    await expect(failed).rejects.toThrow('hook failed');

    expect(calls).toStrictEqual([]);
  });

  end();

  const events = await ctx.core.events.read(before.next, 10);

  expect(events).toStrictEqual(before);
  expect(calls).toStrictEqual(['kept']);
});

test('it rejects a hook token and its query while the next writer still has the transaction', async () => {
  const ctx = await setupTest();

  const attempts: (() => Promise<unknown>)[] = [];

  await withImpTransaction(ctx.db, async (trx) => {
    await withImpSavepoint(trx, async (joined) => {
      expect(joined).not.toHaveProperty('selectFrom');

      const query = await ctx.core.transact(
        (inner) => Promise.resolve(ctx.tables.select(inner).from('networks')),
        joined,
      );

      invariant(!isRefused(query));

      attempts.push(
        () => query.list(),
        () =>
          ctx.core.transact(
            (inner) =>
              ctx.tables.put(inner, 'networks', { id: 'late', name: 'blue', createdAtMs: 7 }),
            joined,
          ),
      );
    });

    await withImpSavepoint(trx, async () => {
      for (const attempt of attempts) {
        await expect(attempt()).rejects.toThrow('outside');
      }
    });
  });

  const rows = await ctx.tables.select().from('networks').list();

  expect(rows).toStrictEqual([]);
});

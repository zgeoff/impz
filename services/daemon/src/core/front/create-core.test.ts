import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readImpById, writeImpMove } from '../../platform/db/list-imps';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildMovingError } from '../../platform/errors/build-not-found-error';
import { buildRefused } from '../build-refused';
import { isRefused } from '../is-refused';
import { toCoreImpID } from '../to-core-imp-id';
import type { Ask, ImpID, Trx, WritableImp } from '../types';
import { createCore } from './create-core';

interface KiteTables {
  readonly imp_leases: {
    readonly impID: ImpID;
    readonly principal: string;
    readonly label: string;
    readonly display: string;
    readonly until: number | null;
    readonly createdAt: number;
  };
}

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const core = createCore({ db: harness.db, imps: harness.impd.imps, now: harness.now });

  await harness.createTestImage('ubuntu');

  const imp = await createReadyImp(harness.client, { name: 'dev' });

  const ask: Ask = { id: toCoreImpID(imp.id), by: 'impd' };

  return {
    row: { principal: 'token:a', label: 'job', display: 'a', until: null, createdAt: 1 },
    refuse: () => Promise.resolve(buildRefused('FORBIDDEN', 'not you')),
    db: harness.db,
    client: harness.client,
    core,
    ask,
    tables: core.openTables<KiteTables>({ feature: 'kites', perImp: { imp_leases: true } }),
  };
}

test('it rolls back a transaction whose work returns a refusal', async () => {
  const ctx = await setupTest();

  const result = await ctx.core.transact(async (trx) => {
    const imp = await ctx.core.imps.writeImp(trx, ctx.ask, { awakeUntilMs: 5000 });

    return isRefused(imp) ? imp : buildRefused('CONFLICT', 'no');
  });

  const stored = await readImpById(ctx.db, ctx.ask.id);

  expect(result).toStrictEqual(buildRefused('CONFLICT', 'no'));
  expect(stored?.holdUntil).toBeNull();
});

test('it reads back a row that it wrote, by the fields’ names', async () => {
  const ctx = await setupTest();

  await ctx.core.transact(async (trx) => {
    const imp = await ctx.core.imps.writeImp(trx, ctx.ask, {});

    return isRefused(imp) ? imp : ctx.tables.putFor(trx, imp, 'imp_leases', ctx.row);
  });

  const rows = await ctx.tables.select('imp_leases').where('until', '=', null).list();

  expect(rows).toStrictEqual([{ ...ctx.row, impID: ctx.ask.id }]);
});

test('it refuses the work of a check that refuses, and runs none of it', async () => {
  const ctx = await setupTest();

  const ran: string[] = [];

  const result = await ctx.core.imps.withImp({ ...ctx.ask, by: ctx.refuse }, (held) => {
    ran.push(held.imp.name);

    return Promise.resolve(null);
  });

  expect(result).toMatchObject({ kind: 'refused', code: 'FORBIDDEN' });
  expect(ran).toBeEmpty();
});

test('it refuses a write about an imp that is gone', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.remove({ name: 'dev' });

  const result = await ctx.core.transact((trx) => ctx.core.imps.writeImp(trx, ctx.ask, {}));

  expect(result).toMatchObject({ kind: 'refused', code: 'NOT_FOUND' });
});

test('it refuses a write about an imp that is moving', async () => {
  const ctx = await setupTest();

  await withImpTransaction(ctx.db, (trx, at) => writeImpMove(trx, at, ctx.ask.id, 'sending'));

  const result = await ctx.core.transact((trx) => ctx.core.imps.writeImp(trx, ctx.ask, {}));

  expect(result).toMatchObject({ kind: 'refused', message: buildMovingError('dev').message });
});

test('it throws on a second hold inside a hold, where it would wait for itself', async () => {
  const ctx = await setupTest();

  const nested = ctx.core.imps.withImp(ctx.ask, () =>
    ctx.core.imps.withImp(ctx.ask, () => Promise.resolve(null)),
  );

  await expect(nested).rejects.toThrow('already holds an imp');
});

test('it throws on a read beside an open transaction', async () => {
  const ctx = await setupTest();

  const reading = ctx.core.transact(() => ctx.tables.select('imp_leases').list());

  await expect(reading).rejects.toThrow('pass the open trx on');
});

test('it throws on a row written with the proof of an earlier transaction', async () => {
  const ctx = await setupTest();
  const proof = await ctx.core.transact((trx) => ctx.core.imps.writeImp(trx, ctx.ask, {}));

  const write = (trx: Trx, imp: WritableImp) => ctx.tables.putFor(trx, imp, 'imp_leases', ctx.row);

  const writing = ctx.core.transact((trx) =>
    isRefused(proof) ? Promise.resolve(proof) : write(trx, proof),
  );

  await expect(writing).rejects.toThrow('another transaction');
});

test('it throws when a second feature opens a table', async () => {
  const ctx = await setupTest();

  expect(() =>
    ctx.core.openTables<KiteTables>({ feature: 'tides', perImp: { imp_leases: true } }),
  ).toThrow('kites owns');
});

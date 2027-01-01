import { expect, test } from 'bun:test';
import { buildMockNewCheckpoint } from '../../test-utils/features/build-mock-new-checkpoint';
import { createTestCheckpointPins } from '../../test-utils/features/create-test-checkpoint-pins';
import { seedAdoptedCheckpoint } from '../../test-utils/features/seed-adopted-checkpoint';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildImpHolder } from './build-imp-holder';

async function setupTest() {
  const database = await createTestDatabase();
  const pins = await createTestCheckpointPins(database.db);

  return {
    ...database,
    pins,
    pin: (checkpoint: Readonly<{ id: string; impId: string }>, caller: string) =>
      pins.transact((trx) => pins.writePin(trx, caller, checkpoint)),
    unpin: (id: string, caller: string | null) =>
      pins.transact((trx) => pins.dropPins(trx, id, caller)),
    readPins: () =>
      database.db.selectFrom('checkpoint_pins').selectAll().orderBy('caller').execute(),
    listPinHolders: async () => {
      const holds = await database.db
        .selectFrom('file_holds')
        .select('holder')
        .where('holder', 'like', 'checkpoints:pin:%')
        .orderBy('holder')
        .execute();

      return holds.map((hold) => hold.holder);
    },
  };
}

test('it keeps one row and one hold for a caller who pins twice', async () => {
  const ctx = await setupTest();

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-1', impId: 'ash' }),
  );

  await ctx.pin(checkpoint, 'token:ci');
  await ctx.pin(checkpoint, 'token:ci');

  expect({ rows: await ctx.readPins(), holders: await ctx.listPinHolders() }).toStrictEqual({
    rows: [{ caller: 'token:ci', files_id: 'cp-1', imp_id: 'ash' }],
    holders: ['checkpoints:pin:token:ci'],
  });
});

test('it refuses files that are gone, and writes no row', async () => {
  const ctx = await setupTest();
  const refused = await ctx.pin({ id: 'cp-none', impId: 'ash' }, 'token:ci');

  expect({ refused, rows: await ctx.readPins() }).toMatchObject({
    refused: { code: 'FILES_MISSING' },
    rows: [],
  });
});

interface DropCase {
  readonly caller: string | null;
  readonly count: number;
  readonly left: string[];
}

test.each<DropCase>([
  { caller: 'token:ci', count: 1, left: ['checkpoints:pin:token:qa'] },
  {
    caller: 'token:none',
    count: 0,
    left: ['checkpoints:pin:token:ci', 'checkpoints:pin:token:qa'],
  },
  { caller: null, count: 2, left: [] },
])('it drops $count of the two pins for the caller $caller', async (row) => {
  const ctx = await setupTest();
  const checkpoint = await seedAdoptedCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: 'ash' }));

  await ctx.pin(checkpoint, 'token:ci');
  await ctx.pin(checkpoint, 'token:qa');

  const count = await ctx.unpin(checkpoint.id, row.caller);
  const rows = await ctx.readPins();

  expect({
    count,
    holders: await ctx.listPinHolders(),
    rows: rows.map((pin) => `checkpoints:pin:${pin.caller}`),
  }).toStrictEqual({ count: row.count, holders: row.left, rows: row.left });
});

test('it leaves the pins of another checkpoint', async () => {
  const ctx = await setupTest();

  const first = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-1', impId: 'ash', label: 'one' }),
  );

  const second = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-2', impId: 'ash', label: 'two' }),
  );

  await ctx.pin(first, 'token:ci');
  await ctx.pin(second, 'token:ci');
  await ctx.unpin(first.id, null);

  const pinned = await ctx.pins.listPinnedIDs();

  expect(pinned).toStrictEqual(new Set(['cp-2']));
});

test('it reports the pin of a checkpoint that two imps hold for a move of either', async () => {
  const ctx = await setupTest();

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-1', impId: 'ash' }),
  );

  await ctx.pins.transact((trx) =>
    ctx.pins.files.holdFiles(trx, 'cp-1', { holder: buildImpHolder('elm') }),
  );

  await ctx.pin(checkpoint, 'token:ci');
  await ctx.pin({ id: 'cp-1', impId: 'elm' }, 'token:ci');

  const omitted = {
    ash: await ctx.pins.readMoveOmission('ash'),
    elm: await ctx.pins.readMoveOmission('elm'),
    oak: await ctx.pins.readMoveOmission('oak'),
  };

  expect(omitted).toStrictEqual({
    ash: { count: 1, what: 'checkpoint pin(s)' },
    elm: { count: 1, what: 'checkpoint pin(s)' },
    oak: null,
  });
});

test('it reports the pin of a checkpoint that its imp no longer holds', async () => {
  const ctx = await setupTest();
  const checkpoint = await seedAdoptedCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: 'ash' }));

  await ctx.pin(checkpoint, 'token:ci');

  await ctx.pins.transact((trx) =>
    ctx.pins.files.dropFiles(trx, { holder: buildImpHolder('ash') }),
  );

  const omitted = await ctx.pins.readMoveOmission('ash');

  expect(omitted).toStrictEqual({ count: 1, what: 'checkpoint pin(s)' });
});

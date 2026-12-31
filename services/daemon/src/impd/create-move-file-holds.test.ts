import { expect, test } from 'bun:test';
import { createFiles } from '../core/files/create-files';
import { createOpenHolds } from '../core/files/create-open-holds';
import { createTransactions } from '../core/tables/create-transactions';
import { withImpTransaction } from '../platform/db/with-imp-transaction';
import { writeArtifactHold } from '../platform/db/write-artifact-hold';
import { createTestArtifacts } from '../test-utils/vm/create-test-artifacts';
import { readArtifactHolders } from '../test-utils/vm/read-artifact-holders';
import { createMoveFileHolds } from './create-move-file-holds';

async function setupTest() {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'disk');

  const transactions = createTransactions(ctx.db);

  const fileHolds = createMoveFileHolds(ctx.db, {
    openHolds: createOpenHolds(),
    files: createFiles(transactions),
    transact: transactions.transact,
  });

  const holdArtifact = async (holder: `set:${string}` | `operation:${string}`) => {
    const created = await ctx.artifacts.createArtifact({
      kind: 'image',
      origin: null,
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder,
    });

    return ctx.requireCreated(created).id;
  };

  return { ...ctx, fileHolds, holdArtifact };
}

test('it drops a ticket’s existing holds and leaves another ticket its own', async () => {
  const ctx = await setupTest();
  const first = await ctx.holdArtifact('set:move-receive/ticket-a');
  const second = await ctx.holdArtifact('set:move-receive/ticket-a');
  const other = await ctx.holdArtifact('set:move-receive/ticket-b');

  await ctx.fileHolds.dropFiles(ctx.fileHolds.buildHolder('move-receive', 'ticket-a'));

  expect({
    first: await readArtifactHolders(ctx.db, first),
    second: await readArtifactHolders(ctx.db, second),
    other: await readArtifactHolders(ctx.db, other),
  }).toStrictEqual({ first: [], second: [], other: ['set:move-receive/ticket-b'] });
});

test('it names one holder for every file of a ticket', async () => {
  const ctx = await setupTest();

  expect<string>(ctx.fileHolds.buildTicketHolder('ticket-a')).toBe('set:ticket/ticket-a');
});

test('it finds only files held by the ticket', async () => {
  const ctx = await setupTest();
  const other = await ctx.holdArtifact('set:move-receive/ticket-b');

  const holder = ctx.fileHolds.buildHolder('move-receive', 'ticket-a');

  const before = await ctx.fileHolds.readIsHeld(holder);
  const own = await ctx.holdArtifact('set:move-receive/ticket-a');

  expect({
    before,
    after: await ctx.fileHolds.readIsHeld(holder),
    own: await ctx.fileHolds.readIsHeld(holder, own),
    other: await ctx.fileHolds.readIsHeld(holder, other),
  }).toStrictEqual({ before: false, after: true, own: true, other: false });
});

test('it keeps a ticket’s holds if the replay commit rolls back', async () => {
  const ctx = await setupTest();
  const id = await ctx.holdArtifact('set:move-receive/ticket-a');

  const holder = ctx.fileHolds.buildHolder('move-receive', 'ticket-a');

  const commit = withImpTransaction(ctx.db, async (trx) => {
    await ctx.fileHolds.dropFiles(holder, trx);

    throw new Error('commit interrupted');
  });

  await expect(commit).rejects.toThrow('commit interrupted');

  const held = await ctx.fileHolds.readIsHeld(holder, id);

  expect(held).toBe(true);
});

test('it leaves a labelled hold when a receiver releases its fetched files', async () => {
  const ctx = await setupTest();
  const id = await ctx.holdArtifact('set:move-receive/ticket-a');

  const holder = ctx.fileHolds.buildHolder('move-receive', 'ticket-a');

  await withImpTransaction(ctx.db, (trx) => writeArtifactHold(trx, id, { holder, label: 'keep' }));

  await ctx.fileHolds.dropFiles(holder);

  const holds = await ctx.db
    .selectFrom('file_holds')
    .select('label')
    .where('holder', '=', holder)
    .where('artifact_id', '=', id)
    .execute();

  const isFetchHeld = await ctx.fileHolds.readIsHeld(holder, id);

  expect({ holds, isFetchHeld }).toStrictEqual({ holds: [{ label: 'keep' }], isFetchHeld: false });
});

test('it transfers an operation’s history hold to its send ticket', async () => {
  const ctx = await setupTest();
  const id = await ctx.holdArtifact('operation:start-a');

  const holder = ctx.fileHolds.buildHolder('move', 'ticket-a');

  const result = await ctx.fileHolds.holdFiles(id, holder, 'operation:start-a');

  expect({ result, holds: await readArtifactHolders(ctx.db, id) }).toStrictEqual({
    result: { kind: 'held' },
    holds: ['set:move/ticket-a'],
  });
});

test('it keeps labelled holds when a send drops its unlisted files', async () => {
  const ctx = await setupTest();

  const holder = ctx.fileHolds.buildHolder('move', 'ticket-a');

  const id = await ctx.holdArtifact('set:move/ticket-a');

  await withImpTransaction(ctx.db, (trx) => writeArtifactHold(trx, id, { holder, label: 'keep' }));
  await withImpTransaction(ctx.db, (trx) => ctx.fileHolds.dropUnlistedFiles(holder, [], trx));

  const holds = await ctx.db
    .selectFrom('file_holds')
    .select('label')
    .where('holder', '=', holder)
    .execute();

  expect(holds).toStrictEqual([{ label: 'keep' }]);
});

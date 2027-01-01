import { expect, test } from 'bun:test';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { withImpTransaction } from '../rows/with-imp-transaction';
import { appendEventAboutImp } from './append-event-about-imp';

test('it logs the event beside the imp as its row is now', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'heron' }));
  const head = await ctx.db.log.readHead();

  const isLogged = await withImpTransaction(ctx.db, (trx, atMs) =>
    appendEventAboutImp(trx, imp.id, { ev: 'MoveStarted', impId: imp.id }, atMs),
  );

  const events = await readLoggedEvents(ctx.db, head);

  expect({ isLogged, events }).toStrictEqual({
    isLogged: true,
    events: [
      {
        ev: 'MoveStarted',
        impId: imp.id,
        name: 'heron',
        imp,
        seq: expect.any(Number),
        at: expect.any(Date),
      },
    ],
  });
});

test('it logs nothing about an imp that is gone', async () => {
  const ctx = await createTestDatabase();
  const head = await ctx.db.log.readHead();

  const isLogged = await withImpTransaction(ctx.db, (trx, atMs) =>
    appendEventAboutImp(trx, 'imp-gone', { ev: 'MoveAborted', impId: 'imp-gone' }, atMs),
  );

  const events = await readLoggedEvents(ctx.db, head);

  expect({ isLogged, events }).toStrictEqual({ isLogged: false, events: [] });
});

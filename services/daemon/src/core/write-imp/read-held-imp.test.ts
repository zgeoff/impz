import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpID } from '../tables/types';
import { isHeldRecord } from '../turns/is-held-record';
import { RECORD } from './constants';
import { readHeldImp } from './read-held-imp';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');

  return harness;
}

test('it answers what the turn wrote, and the turn still has the imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  const core = ctx.impd.tableCore;

  const seen = await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    await core.transact((trx) =>
      core.imps.writeImp(trx, { id: toTagged<ImpID>(imp.id), by: 'impd' }, { httpPort: 8099 }),
    );

    const current = await readHeldImp(ctx.db, held);

    return { httpPort: current.httpPort, isHeld: isHeldRecord(current[RECORD]) };
  });

  expect(seen).toStrictEqual({ httpPort: 8099, isHeld: true });
});

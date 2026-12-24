import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readImpByName } from '../../platform/db/list-imps';
import { readSleepMeta } from './read-sleep-meta';
import { seedRestoredSleep } from './seed-restored-sleep';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack);
}

test('#seedRestoredSleep puts a woken imp back to sleep on the memory it woke from', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const slept = await readSleepMeta(ctx.db, created.id);

  await ctx.client.imps.wake({ name: 'dev' });

  await seedRestoredSleep(ctx, created.id);

  const imp = await readImpByName(ctx.db, 'dev');
  const restored = await readSleepMeta(ctx.db, created.id);

  expect({ state: imp?.state, vmId: imp?.vmId, restored }).toStrictEqual({
    state: 'sleeping',
    vmId: null,
    restored: slept,
  });
});

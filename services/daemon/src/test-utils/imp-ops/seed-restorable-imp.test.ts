import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readImpByName } from '../../platform/db/list-imps';
import { seedRestorableImp } from './seed-restorable-imp';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack, {});
}

test.each(['running', 'sleeping', 'stopped'] as const)(
  'it leaves a %s imp on its new disk, with a checkpoint of the old one',
  async (state) => {
    const ctx = await setupTest();
    const seeded = await seedRestorableImp(ctx, state);
    const imp = await readImpByName(ctx.db, 'dev');
    const checkpoints = await ctx.client.checkpoints.list({ name: 'dev' });

    expect({
      state: imp?.state,
      diskBytes: imp?.diskBytes,
      mark: await Bun.file(seeded.disk).slice(0, 1).text(),
      checkpointIds: checkpoints.map((checkpoint) => checkpoint.id),
    }).toStrictEqual({
      state,
      diskBytes: 2 * 1024 ** 2,
      mark: 'B',
      checkpointIds: [seeded.checkpointId],
    });
  },
);

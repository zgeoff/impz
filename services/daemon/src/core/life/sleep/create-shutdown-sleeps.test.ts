import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { waitForOutcome } from '../../../test-utils/core/wait-for-outcome';
import { withNamedImp } from '../../../test-utils/core/with-named-imp';
import { readImpByName } from '../../rows/list-imps';
import type { ImpID } from '../../tables/types';

async function setupTest(env: Readonly<Record<string, string>> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { env });

  await harness.createTestImage('ubuntu');

  return harness;
}

test('it sleeps held and connected imps when impd stops', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.impd.tableCore.transact((trx) =>
    ctx.impd.tableCore.imps.writeImp(
      trx,
      { id: toTagged<ImpID>(imp.id), by: 'impd' },
      { awakeUntilMs: ctx.now() + 60_000 },
    ),
  );

  const release = ctx.imps.tracker.open(imp.id, 'exec');

  onTestFinished(release);

  await ctx.imps.sleepAllImps();

  const after = await readImpByName(ctx.db, 'dev');

  expect(after?.state).toBe('sleeping');
});

test('it waits for a boot under way and sleeps that imp when impd stops', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  const gate = ctx.fake.hold('boot');
  const starting = withNamedImp(ctx.db, 'dev', ctx.imps.startImp);

  await gate.reached;

  const stopping = ctx.imps.sleepAllImps();

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  gate.release();

  await Promise.all([starting, stopping]);

  const after = await readImpByName(ctx.db, 'dev');

  expect(after?.state).toBe('sleeping');
});

test('it refuses a boot once impd is stopping', async () => {
  const ctx = await setupTest();

  await ctx.imps.createImp({ name: 'dev' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  await ctx.imps.sleepAllImps();

  await expect(withNamedImp(ctx.db, 'dev', ctx.imps.startImp)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'impd is stopping',
  });
});

test('it neither hangs nor wakes anything when a governor pass meets impd stopping', async () => {
  const ctx = await setupTest({ IMP_RAM_BUDGET_MIB: '500', IMP_DEFAULT_MEMORY_MIB: '256' });

  await ctx.imps.createImp({ name: 'a' });
  await ctx.imps.createImp({ name: 'b' });

  const gate = ctx.fake.hold('sleep');
  const enforcing = ctx.governor.enforce();
  const stopping = ctx.imps.sleepAllImps();

  await gate.reached;

  gate.release();

  const enforced = await waitForOutcome(enforcing, 10_000);
  const stopped = await waitForOutcome(stopping, 10_000);
  const imps = await ctx.imps.listImps();

  expect(enforced).toBe('done');
  expect(stopped).toBe('done');
  expect(imps.map((imp) => imp.state)).toStrictEqual(['sleeping', 'sleeping']);
});

test('it refuses a create once impd is stopping, and leaves no imp', async () => {
  const ctx = await setupTest();

  await ctx.imps.sleepAllImps();

  await expect(ctx.imps.createImp({ name: 'late' })).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'impd is stopping',
  });

  const late = await readImpByName(ctx.db, 'late');

  expect(late).toBeUndefined();
});

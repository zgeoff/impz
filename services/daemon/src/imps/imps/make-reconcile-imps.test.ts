import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../platform/db/list-imps';
import { getStubPid } from '../../test-utils/imps/get-stub-pid';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: {
      IMP_RAM_BUDGET_MIB: '1400',
      IMP_WAKE_RESERVE_MIB: '512',
      IMP_WATCHDOG_ACTION: 'restart',
      IMP_WATCHDOG_TIMEOUT_S: '10',
    },
    frozenClockMs: Date.UTC(2026, 3, 21),
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'peer', memoryMib: 512 });
  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 512 });

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(ctx.client.imps.sleep({ name: 'dev' }), 'the test replaces impd during sleep');

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  const pid = getStubPid(ctx.fake, running);

  await ctx.restartImpd(undefined, { env: { IMP_RAM_BUDGET_MIB: '700' } });

  return { ctx, running, pid };
}

test('it resumes a paused guest once its peer releases RAM without another impd restart', async () => {
  const trial = await setupTest();

  const ctx = trial.ctx;

  expect(ctx.fake.readState(trial.pid)).toBe('Paused');
  expect(ctx.imps.isImpBusy(trial.running.id)).toBeTrue();

  const admit = spyOn(ctx.governor, 'admit');

  onTestFinished(() => {
    admit.mockRestore();
  });

  ctx.imps.watchdog.observe(trial.running, false);

  await ctx.tickers.fire('governor');
  await ctx.tickers.fire('idle');

  ctx.advance(11_000);

  await ctx.tickers.fire('governor');
  await ctx.tickers.fire('idle');
  await ctx.imps.watchdog.settle();

  expect(ctx.fake.readState(trial.pid)).toBe('Paused');
  expect(admit).toHaveBeenCalledTimes(2);
  expect(ctx.imps.watchdog.readSilentSince(trial.running)).toBeNull();

  const peer = await readImpByName(ctx.db, 'peer');

  expect(peer?.state).toBe('running');

  await ctx.client.imps.stop({ name: 'peer', force: true });
  await ctx.tickers.fire('governor');
  await ctx.tickers.fire('governor');

  expect(admit).toHaveBeenCalledTimes(3);
  expect(ctx.fake.readState(trial.pid)).toBe('Running');
  expect(ctx.imps.isImpBusy(trial.running.id)).toBeFalse();

  const resumed = await readImpByName(ctx.db, 'dev');

  expect(resumed?.vmId).toBe(trial.running.vmId);
});

test('it forgets a paused guest replaced before the next admission pass', async () => {
  const trial = await setupTest();

  const ctx = trial.ctx;

  expect(ctx.imps.isImpBusy(trial.running.id)).toBeTrue();

  await ctx.client.imps.stop({ name: 'dev', force: true });
  await ctx.client.imps.stop({ name: 'peer', force: true });
  await ctx.client.imps.start({ name: 'dev' });

  const next = await readImpByName(ctx.db, 'dev');

  invariant(typeof next?.vmId === 'string');

  await ctx.tickers.fire('governor');

  expect(ctx.fake.alive.has(trial.pid)).toBeFalse();
  expect(next.vmId).not.toBe(trial.running.vmId);
  expect(ctx.fake.readState(getStubPid(ctx.fake, next))).toBe('Running');
  expect(ctx.imps.isImpBusy(trial.running.id)).toBeFalse();
});

test('it forgets a paused guest removed before the next admission pass', async () => {
  const trial = await setupTest();

  const ctx = trial.ctx;

  expect(ctx.imps.isImpBusy(trial.running.id)).toBeTrue();

  await ctx.client.imps.remove({ name: 'dev' });
  await ctx.tickers.fire('governor');

  expect(ctx.fake.alive.has(trial.pid)).toBeFalse();

  const removed = await readImpByName(ctx.db, 'dev');

  expect(removed).toBeUndefined();
  expect(ctx.imps.isImpBusy(trial.running.id)).toBeFalse();
});

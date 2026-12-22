import { expect, onTestFinished, test } from 'bun:test';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { listImps } from '../platform/db/list-imps';

// the governor counts each stub VM at 300 MiB
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    frozenClockMs: Date.UTC(2026, 0, 1),
  });

  return harness;
}

test('it skips a victim whose lock another boot holds instead of waiting for it', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'a' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'b' });

  const gate = ctx.fake.hold('sleep');
  const admitting = ctx.governor.admit({ id: 'x', name: 'x', reserveMib: 600, memoryMib: 600 });

  await gate.reached;

  const restoring = ctx.imps.lockImp({ kind: 'name', name: 'b' }, async (imp) => {
    const halted = await ctx.imps.haltImp(imp);

    return ctx.imps.bootImp(halted);
  });

  await waitFor(() => {
    expect(ctx.fake.stops).toHaveLength(1);
  });

  gate.release();

  const [admitted, restored] = await Promise.allSettled([admitting, restoring]);

  expect(admitted.status).toBe('fulfilled');
  expect(restored).toMatchObject({ status: 'rejected', reason: { code: 'RAM_BUDGET_EXCEEDED' } });
});

test('it stops sleeping imps for a rejected admit once a sleep fails', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '1000');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'a' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'b' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'c' });

  ctx.fake.queue('sleep', 'ok', 'fail');

  await expect(
    ctx.governor.admit({ id: 'x', name: 'x', reserveMib: 900, memoryMib: 900 }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  const imps = await listImps(ctx.db);

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([
    ['a', 'sleeping'],
    ['b', 'running'],
    ['c', 'running'],
  ]);

  expect(ctx.fake.alive.size).toBe(2);
});

test('it stops sleeping imps for a rejected admit once the lock of a victim is taken', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '1000');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'a' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'b' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'c' });

  const sleeping = ctx.fake.hold('sleep');
  const admitting = ctx.governor.admit({ id: 'x', name: 'x', reserveMib: 900, memoryMib: 900 });

  await sleeping.reached;

  const locked = Promise.withResolvers<void>();
  const unlock = Promise.withResolvers<void>();

  onTestFinished(() => {
    unlock.resolve();
  });

  const locking = ctx.imps.lockImp({ kind: 'name', name: 'b' }, () => {
    locked.resolve();

    return unlock.promise;
  });

  await locked.promise;

  sleeping.release();

  await expect(admitting).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  unlock.resolve();

  await locking;

  const imps = await listImps(ctx.db);

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([
    ['a', 'sleeping'],
    ['b', 'running'],
    ['c', 'running'],
  ]);

  expect(ctx.fake.alive.size).toBe(2);
});

test('it picks again past a failed sleep and fits an admit when the rest is enough', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '1300');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'a' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'b' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'c' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'd' });

  ctx.fake.queue('sleep', 'ok', 'fail');

  await ctx.governor.admit({ id: 'x', name: 'x', reserveMib: 900, memoryMib: 900 });

  const imps = await listImps(ctx.db);

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([
    ['a', 'sleeping'],
    ['b', 'running'],
    ['c', 'sleeping'],
    ['d', 'sleeping'],
  ]);
});

test('it logs the host stall from the /proc counters with no reader passed in', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'plain' });

  expect(ctx.logs).toSatisfyAny(
    (line: string) =>
      line.startsWith('INFO impd.imps imp=plain booted VM ') &&
      /; host stall .*steal=\d+ms(?: thp_fault_alloc=\d+ thp_fault_fallback=\d+ compact_stall=\d+)?$/u.test(
        line,
      ),
  );
});

import { expect, onTestFinished, test } from 'bun:test';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { listImps } from '../platform/db/list-imps';

// the governor counts each stub VM at 300 MiB
async function setupTest(options: Pick<TestImpdOptions, 'guest'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    ...options,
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

  const restoring = ctx.imps.withImp({ kind: 'name', name: 'b' }, async (imp) => {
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

  const locking = ctx.imps.withImp({ kind: 'name', name: 'b' }, () => {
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

test('it shares one queue with ID waits and tries on a live guest', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'ash' });

  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const events: string[] = [];

  onTestFinished(() => {
    gate.resolve();
  });

  const holder = ctx.imps.withImp({ kind: 'name', name: 'ash' }, async () => {
    entered.resolve();

    await gate.promise;

    events.push('released');
  });

  await entered.promise;

  const successor = ctx.imps.withImpId(imp.id, (held) =>
    Promise.resolve(events.push(held?.name ?? 'absent')),
  );

  const queued = ctx.imps.countTurnQueue(imp.id);

  const tried = await ctx.imps.tryWithImp(imp.id, () => Promise.resolve('unexpected'));

  gate.resolve();

  await Promise.all([holder, successor]);

  expect({
    queued,
    tried,
    events,
    warnings: ctx.logs.filter((line) => line.includes('nested wait')),
  }).toStrictEqual({
    queued: 2,
    tried: { ran: false },
    events: ['released', 'ash'],
    warnings: [],
  });
});

test('it logs a wait for a second free guest and lets both calls finish', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('ubuntu');

  const first = await ctx.imps.createImp({ name: 'ash' });
  const second = await ctx.imps.createImp({ name: 'oak' });

  const result = await ctx.imps.withImpId(first.id, () =>
    ctx.imps.withImp({ kind: 'name', name: 'oak' }, (imp) => Promise.resolve(imp.name)),
  );

  expect({
    result,
    warnings: ctx.logs.filter((line) => line.includes('nested wait')),
  }).toStrictEqual({
    result: 'oak',
    warnings: [
      expect.stringContaining(
        `WARNING impd.imps imp=ash nested wait for imp ${second.id} while holding ${first.id}`,
      ),
    ],
  });
});

test('it reports a guest open inside a turn even when no wake is needed', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('ubuntu');

  const first = await ctx.imps.createImp({ name: 'first' });
  const second = await ctx.imps.createImp({ name: 'second' });

  const guest = await ctx.imps.withImpId(first.id, () =>
    ctx.imps.openGuest({ kind: 'name', name: second.name }, { mode: 'wake', countAs: 'exec' }),
  );

  guest.end();

  expect(ctx.logs.filter((line) => line.includes('nested wait'))).toStrictEqual([
    expect.stringContaining(`nested wait for imp ${second.id} while holding ${first.id}`),
  ]);
});

test('it reports one guest wait when an inner open also has to wake the guest', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('ubuntu');

  const first = await ctx.imps.createImp({ name: 'jade' });
  const second = await ctx.imps.createImp({ name: 'clay' });

  await ctx.imps.sleepImp({ kind: 'name', name: second.name });

  const guest = await ctx.imps.withImpId(first.id, () =>
    ctx.imps.openGuest({ kind: 'name', name: second.name }, { mode: 'wake', countAs: 'exec' }),
  );

  guest.end();

  expect(ctx.logs.filter((line) => line.includes('nested wait'))).toStrictEqual([
    expect.stringContaining(`nested wait for imp ${second.id} while holding ${first.id}`),
  ]);
});

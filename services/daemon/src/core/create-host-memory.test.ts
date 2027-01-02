import { expect, onTestFinished, test } from 'bun:test';
import { waitForOperation } from '@impz/client';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { readAskByName } from '../test-utils/core/read-ask-by-name';
import { requireAnswer } from '../test-utils/core/require-answer';
import { listImps } from './rows/list-imps';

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

  const admitting = ctx.governor.admit({
    vmId: 'v_x',
    id: 'x',
    name: 'x',
    reserveMib: 600,
    memoryMib: 600,
  });

  await gate.reached;

  const ask = await readAskByName(ctx.db, 'b');

  const restoring = ctx.imps.withImp(ask, async (imp) => {
    const halted = await ctx.imps.haltImp(imp, 'asked');

    return ctx.imps.requireRunningImp(requireAnswer(halted));
  });

  await waitFor(() => {
    expect(ctx.fake.stops).toHaveLength(1);
  });

  gate.release();

  const [admitted, restored] = await Promise.allSettled([admitting, restoring]);

  expect(admitted.status).toBe('fulfilled');

  expect(restored).toMatchObject({
    status: 'fulfilled',
    value: { kind: 'refused', code: 'RAM_BUDGET_EXCEEDED' },
  });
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
    ctx.governor.admit({ vmId: 'v_x', id: 'x', name: 'x', reserveMib: 900, memoryMib: 900 }),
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

  const admitting = ctx.governor.admit({
    vmId: 'v_x',
    id: 'x',
    name: 'x',
    reserveMib: 900,
    memoryMib: 900,
  });

  await sleeping.reached;

  const locked = Promise.withResolvers<void>();
  const unlock = Promise.withResolvers<void>();

  onTestFinished(() => {
    unlock.resolve();
  });

  const ask = await readAskByName(ctx.db, 'b');

  const locking = ctx.imps.withImp(ask, () => {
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

  await ctx.governor.admit({ vmId: 'v_x', id: 'x', name: 'x', reserveMib: 900, memoryMib: 900 });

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

  const holder = ctx.imps.withImp({ id: imp.id, by: 'impd' }, async () => {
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

test('it refuses a wait for a second free guest', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('ubuntu');

  const first = await ctx.imps.createImp({ name: 'ash' });
  const second = await ctx.imps.createImp({ name: 'oak' });

  const result = ctx.imps.withImpId(first.id, () =>
    ctx.imps.withImp({ id: second.id, by: 'impd' }, (imp) => Promise.resolve(imp.name)),
  );

  await expect(result).rejects.toThrow('nested wait');

  expect(ctx.logs.filter((line) => line.includes('nested wait'))).toStrictEqual([
    expect.stringContaining(
      `WARNING impd.imps imp=ash nested wait for imp ${second.id} while holding ${first.id}`,
    ),
  ]);
});

test.each(['wait', 'wake'] as const)(
  'it refuses a %s guest open inside a turn even when no wake is needed',
  async (mode) => {
    const ctx = await setupTest({ guest: {} });

    await ctx.createTestImage('ubuntu');

    const first = await ctx.imps.createImp({ name: 'first' });
    const second = await ctx.imps.createImp({ name: 'second' });

    const guest = ctx.imps.withImpId(first.id, () =>
      ctx.imps.openGuest({ id: second.id, by: 'impd' }, { mode, countAs: 'exec' }),
    );

    await expect(guest).rejects.toThrow('nested wait');

    expect(ctx.imps.tracker.count(second.id)).toBe(0);

    expect(ctx.logs.filter((line) => line.includes('nested wait'))).toStrictEqual([
      expect.stringContaining(`nested wait for imp ${second.id} while holding ${first.id}`),
    ]);
  },
);

test('it refuses one guest wait when an inner open also has to wake the guest', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('ubuntu');

  const first = await ctx.imps.createImp({ name: 'jade' });
  const second = await ctx.imps.createImp({ name: 'clay' });

  await ctx.imps.sleepImp({ id: second.id, by: 'impd' });

  const guest = ctx.imps.withImpId(first.id, () =>
    ctx.imps.openGuest({ id: second.id, by: 'impd' }, { mode: 'wake', countAs: 'exec' }),
  );

  await expect(guest).rejects.toThrow('nested wait');

  expect(ctx.imps.tracker.count(second.id)).toBe(0);

  expect(ctx.logs.filter((line) => line.includes('nested wait'))).toStrictEqual([
    expect.stringContaining(`nested wait for imp ${second.id} while holding ${first.id}`),
  ]);
});

test('it allows a nonblocking guest open during another turn', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('ubuntu');

  const first = await ctx.imps.createImp({ name: 'jade' });
  const second = await ctx.imps.createImp({ name: 'clay' });

  const opened = await ctx.imps.withImpId(first.id, () =>
    ctx.imps.openGuest({ id: second.id, by: 'impd' }, { mode: 'now', countAs: 'exec' }),
  );

  const guest = requireAnswer(opened);

  guest.end();

  expect(guest.available).toBeTrue();
  expect(ctx.logs.filter((line) => line.includes('nested wait'))).toStrictEqual([]);
});

test('it refuses a nested create before inserting the new imp', async () => {
  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('ubuntu');

  const first = await ctx.imps.createImp({ name: 'moss' });

  const nested = ctx.imps.withImpId(first.id, () => ctx.imps.createImp({ name: 'reed' }));

  await expect(nested).rejects.toThrow('nested wait');

  const rows = await listImps(ctx.db);

  expect(rows.map((row) => row.name)).toStrictEqual(['moss']);
  expect(ctx.logs.filter((line) => line.includes('nested wait'))).toHaveLength(1);
});

test('it refuses a create once making room takes 60 s, tries no other victim, and creates the imp on a retry', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '1000');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'a' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'b' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'c' });

  // the new imp reserves 500 MiB, so two of the three imps have to sleep for it
  const input = { name: 'dev', memoryMib: 1000 };
  const sleeping = ctx.fake.hold('sleep');

  const created = await ctx.client.imps.startCreate(input);

  await sleeping.reached;

  ctx.advance(60_000);
  sleeping.release();

  const refused = await toSettledResult(waitForOperation(ctx.client, created.id));
  const operation = await ctx.client.operations.get({ id: created.id });
  const left = await listImps(ctx.db);
  const retried = await ctx.client.imps.startCreate(input);

  await waitForOperation(ctx.client, retried.id);

  const imps = await listImps(ctx.db);

  expect(refused.status).toBe('rejected');

  expect(operation.error).toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'the host is still making room for dev; try again',
  });

  expect(left.map((imp) => [imp.name, imp.state])).toStrictEqual([
    ['a', 'sleeping'],
    ['b', 'running'],
    ['c', 'running'],
  ]);

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([
    ['a', 'sleeping'],
    ['b', 'sleeping'],
    ['c', 'running'],
    ['dev', 'running'],
  ]);
});

test('it keeps an imp asleep when making room for its wake takes 60 s, and wakes it on a retry', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'a' });
  await ctx.client.imps.sleep({ name: 'a' });
  await ctx.imps.createImp({ name: 'b' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'c' });

  const sleeping = ctx.fake.hold('sleep');
  const waking = toSettledResult(ctx.client.imps.wake({ name: 'a' }));

  await sleeping.reached;

  ctx.advance(60_000);
  sleeping.release();

  const refused = await waking;
  const left = await listImps(ctx.db);
  const woken = await ctx.client.imps.wake({ name: 'a' });

  expect(refused).toMatchObject({
    status: 'rejected',
    reason: {
      code: 'SERVICE_UNAVAILABLE',
      message: 'the host is still making room for a; try again',
    },
  });

  expect(left.map((imp) => [imp.name, imp.state])).toStrictEqual([
    ['a', 'sleeping'],
    ['b', 'sleeping'],
    ['c', 'running'],
  ]);

  expect(woken.state).toBe('running');
});

test('it leaves nothing of an imp that impd makes for its own work when making room takes 60 s', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'a' });

  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'b' });

  const sleeping = ctx.fake.hold('sleep');
  const creating = toSettledResult(ctx.imps.createImp({ name: 'dev', memoryMib: 800 }));

  await sleeping.reached;

  ctx.advance(60_000);
  sleeping.release();

  const refused = await creating;
  const imps = await listImps(ctx.db);

  expect(refused).toMatchObject({ status: 'rejected', reason: { code: 'SERVICE_UNAVAILABLE' } });
  expect(imps.map((imp) => imp.name)).toStrictEqual(['a', 'b']);
});

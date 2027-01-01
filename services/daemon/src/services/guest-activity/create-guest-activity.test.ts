import { expect, mock, test } from 'bun:test';
import { buildSeedClaim } from '@impz/testing/stand-in/build-seed-claim';
import type { Imp } from '../../core/write-imp/imp';
import { buildMockCoreImp } from '../../test-utils/imps/build-mock-core-imp';
import { buildStubDial } from '../../test-utils/vm/build-stub-dial';
import { createGuestActivity } from './create-guest-activity';

type LoopDeps = Parameters<ReturnType<typeof createGuestActivity>['createLoop']>[0];

type Reading = NonNullable<Awaited<ReturnType<LoopDeps['ask']>>>;

function setupTest(imp: Imp, reading: Reading) {
  const activity = createGuestActivity();
  const state = { free: true };
  const follow = mock<LoopDeps['followers'][number]['follow']>(() => {});
  const ask = mock<LoopDeps['ask']>(() => Promise.resolve(reading));
  const logError = mock<LoopDeps['logError']>(() => {});
  const repairImp = mock<LoopDeps['repairImp']>(() => Promise.resolve(imp));
  const end = mock(() => {});

  const deps = {
    now: () => 500,
    readImp: () => Promise.resolve(imp),
    listImps: () => Promise.resolve([imp]),
    isGuestExpected: () => true,
    isBusy: () => false,
    observe: () => ({ isFree: () => state.free, findRepair: () => null, end }),
    waitForRepair: (repair) => repair,
    openGuest: (guest) =>
      Promise.resolve({ vmID: guest.vmID, dial: buildStubDial('reachable'), isGone: false }),
    ask,
    repairImp,
    readCPUMs: () => Promise.resolve(320),
    forget: () => {},
    followers: [{ name: 'reader', follow }],
    logError,
  } satisfies LoopDeps;

  return { imp, reading, state, deps, follow, ask, repairImp, logError, end, activity };
}

test('it shares one answer in order and names the follower that threw', async () => {
  const guest = buildMockCoreImp({ id: 'oak', vmID: 'first' });
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);
  const calls: string[] = [];

  const error = new Error('missing log');

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    followers: [
      {
        name: 'first',
        follow: async (imp, seen) => {
          calls.push('first');

          await ctx.follow(imp, seen);

          throw error;
        },
      },
      {
        name: 'second',
        follow: (imp, seen) => {
          calls.push('second');

          return ctx.follow(imp, seen);
        },
      },
    ],
  });

  await loop.runCheck();

  expect(ctx.ask).toHaveBeenCalledTimes(1);
  expect(calls).toStrictEqual(['first', 'second']);
  expect(ctx.logError).toHaveBeenCalledWith(ctx.imp.id, 'first', error);

  expect(ctx.follow.mock.calls).toStrictEqual([
    [ctx.imp, { kind: 'answered', reading: ctx.reading, cpuMs: 320, atMs: 500 }],
    [ctx.imp, { kind: 'answered', reading: ctx.reading, cpuMs: 320, atMs: 500 }],
  ]);

  expect(ctx.activity.readLast(ctx.imp.id, 'first')).toBe(ctx.reading);
  expect(ctx.activity.readLast(ctx.imp.id, 'second')).toBeNull();
});

test('it gives a follower the imp as it is once the guest has answered', async () => {
  const guest = buildMockCoreImp({ id: 'oak', vmID: 'first', lastActiveAtMs: 100 });
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);
  const touched = { ...guest, lastActiveAtMs: 400 };

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    readImp: () => Promise.resolve(touched),
  });

  await loop.runCheck();

  expect(ctx.follow.mock.calls).toStrictEqual([
    [touched, { kind: 'answered', reading: answer, cpuMs: 320, atMs: 500 }],
  ]);
});

test('it clears the last answer on silence and gives followers no reading', async () => {
  const guest = buildMockCoreImp({ id: 'oak', vmID: 'first' });
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);

  ctx.ask.mockResolvedValueOnce(answer).mockResolvedValueOnce(null);

  const loop = ctx.activity.createLoop(ctx.deps);

  await loop.runCheck();
  await loop.runCheck();

  expect(ctx.follow).toHaveBeenLastCalledWith(ctx.imp, { kind: 'silent', cpuMs: 320, atMs: 500 });
  expect(ctx.activity.readLast(ctx.imp.id, 'first')).toBeNull();
});

test('it skips a busy imp and a claimed builder without asking either', async () => {
  const guest = buildMockCoreImp({ id: 'oak', vmID: 'first' });
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);
  const builder = buildMockCoreImp({ id: 'ash', claim: buildSeedClaim('ash', 'ash', 'builder') });

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    listImps: () => Promise.resolve([ctx.imp, builder]),
    isBusy: (id) => id === ctx.imp.id,
  });

  await loop.runCheck();

  expect(ctx.ask).not.toHaveBeenCalled();
  expect(ctx.follow).toHaveBeenCalledWith(ctx.imp, { kind: 'skipped' });
  expect(ctx.follow).toHaveBeenCalledWith(builder, { kind: 'skipped' });
});

test('it skips a claimed imp and leaves out one whose guest is not expected here', async () => {
  const claimed = buildMockCoreImp({ id: 'ash', claim: buildSeedClaim('ash', 'ash', 'sending') });
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(claimed, answer);

  const arriving = buildMockCoreImp({
    id: 'elm',
    claim: buildSeedClaim('elm', 'elm', 'receiving'),
  });

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    listImps: () => Promise.resolve([claimed, arriving]),
    isGuestExpected: (claim) => claim !== arriving.claim,
  });

  await loop.runCheck();

  expect(ctx.ask).not.toHaveBeenCalled();
  expect(ctx.follow.mock.calls).toStrictEqual([[claimed, { kind: 'skipped' }]]);
});

test.each([
  { answered: true, reply: { tcpConnections: 0, sessions: [], inner: null } },
  { answered: false, reply: null },
])(
  'it skips a reading when a turn starts during the request (answered: $answered)',
  async (scenario) => {
    const guest = buildMockCoreImp({ id: 'oak', vmID: 'first' });
    const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
    const ctx = setupTest(guest, answer);

    const loop = ctx.activity.createLoop({
      ...ctx.deps,
      ask: () => {
        ctx.state.free = false;

        return Promise.resolve(scenario.reply);
      },
    });

    await loop.runCheck();

    expect(ctx.follow).toHaveBeenCalledWith(ctx.imp, { kind: 'skipped' });
    expect(ctx.activity.readLast(ctx.imp.id, 'first')).toBeNull();
    expect(ctx.repairImp).not.toHaveBeenCalled();
    expect(ctx.end).toHaveBeenCalledTimes(1);
  },
);

test('it repairs a dead VM without telling followers of a silence', async () => {
  const guest = buildMockCoreImp({ id: 'oak', vmID: 'first' });
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);

  ctx.ask.mockResolvedValueOnce(null);
  ctx.repairImp.mockResolvedValueOnce({ ...guest, state: 'stopped', vmID: null });

  const loop = ctx.activity.createLoop(ctx.deps);

  await loop.runCheck();

  expect(ctx.repairImp).toHaveBeenCalledWith(ctx.imp.id);
  expect(ctx.follow).not.toHaveBeenCalled();
});

test('it finishes other guests independently and waits for a slow one before the next pass', async () => {
  const guest = buildMockCoreImp({ id: 'oak', vmID: 'first' });
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();

  const error = new Error('read failed');

  const fast = buildMockCoreImp({ id: 'elm', vmID: 'second' });
  const broken = buildMockCoreImp({ id: 'pine', vmID: 'third' });
  const all = [ctx.imp, fast, broken];
  const listImps = mock(() => Promise.resolve(all));

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    listImps,
    readImp: (id) => Promise.resolve(all.find((imp) => imp.id === id) ?? null),
    openGuest: mock(ctx.deps.openGuest)
      .mockImplementationOnce(async (imp) => {
        started.resolve();

        await release.promise;

        return ctx.deps.openGuest(imp);
      })
      .mockImplementationOnce(ctx.deps.openGuest)
      .mockRejectedValueOnce(error),
    followers: [
      {
        name: 'reader',
        follow: (imp, seen) => {
          completed.resolve();

          return ctx.follow(imp, seen);
        },
      },
    ],
  });

  const pass = loop.runCheck();

  await Promise.all([started.promise, completed.promise]);

  const pending = loop.runCheck();
  const first = [...ctx.follow.mock.calls];

  release.resolve();

  await Promise.all([pass, pending]);

  expect(first).toStrictEqual([
    [fast, { kind: 'answered', reading: ctx.reading, cpuMs: 320, atMs: 500 }],
  ]);

  expect(ctx.logError).toHaveBeenCalledWith('pine', null, error);
  expect(ctx.follow).toHaveBeenCalledTimes(2);
  expect(listImps).toHaveBeenCalledTimes(1);
});

test('it checks the VM after a repair still running when the guest replies', async () => {
  const guest = buildMockCoreImp({ id: 'elm', vmID: 'first' });
  const answer = { tcpConnections: 1, sessions: [], inner: { up: true, restarts: 2 } };
  const ctx = setupTest(guest, answer);
  const active = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const readImp = mock<LoopDeps['readImp']>(() => Promise.resolve(guest));

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    readImp,
    isBusy: () => !ctx.state.free,
    observe: () => ({ ...ctx.deps.observe(), findRepair: () => active.promise }),
    ask: () => {
      ctx.state.free = false;

      return Promise.resolve(answer);
    },
    waitForRepair: (repair) => {
      waiting.resolve();

      return repair;
    },
  });

  const checking = loop.runCheck();

  await Promise.race([waiting.promise, checking]);

  const premature = ctx.activity.readLast(guest.id, 'first');

  ctx.state.free = true;

  active.resolve();

  await checking;

  expect(premature).toBeNull();
  expect(readImp).toHaveBeenCalledWith(guest.id);

  expect(ctx.follow).toHaveBeenCalledWith(guest, {
    kind: 'answered',
    reading: answer,
    cpuMs: 320,
    atMs: 500,
  });
});

test('it skips the result if the repair outlives the guest deadline', async () => {
  const guest = buildMockCoreImp({ id: 'elm', vmID: 'first' });
  const answer = { tcpConnections: 1, sessions: [], inner: { up: true, restarts: 2 } };
  const ctx = setupTest(guest, answer);
  const active = Promise.withResolvers<void>();
  const waitForRepair = mock<LoopDeps['waitForRepair']>(() => Promise.reject(new Error('expired')));
  const clock = { nowMs: 1000 };

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    now: () => clock.nowMs,
    observe: () => ({ ...ctx.deps.observe(), findRepair: () => active.promise }),
    ask: () => {
      clock.nowMs += 850;

      return Promise.resolve(answer);
    },
    waitForRepair,
  });

  await loop.runCheck();

  active.resolve();

  expect(waitForRepair).toHaveBeenCalledWith(active.promise, 150);
  expect(ctx.follow).toHaveBeenCalledWith(guest, { kind: 'skipped' });
  expect(ctx.activity.readLast(guest.id, 'first')).toBeNull();
});

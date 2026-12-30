import { expect, mock, test } from 'bun:test';
import { createGuestActivity } from './create-guest-activity';

interface TestGuest {
  readonly id: string;
  readonly vmId: string;
  readonly state: string;
  readonly claim?: { readonly isHidden: boolean; readonly ownerMay: string } | undefined;
}

interface TestReading {
  readonly tcpConnections: number;
  readonly sessions: never[];
  readonly inner: { readonly up: boolean; readonly restarts: number };
}

function setupTest(imp: TestGuest, reading: TestReading) {
  const activity = createGuestActivity();
  const state = { free: true };
  const follow = mock<(guest: unknown, seen: unknown) => void>(() => {});
  const ask = mock(() => Promise.resolve(reading));
  const logError = mock(() => {});
  const repairImp = mock(() => Promise.resolve(imp));
  const end = mock(() => {});

  const deps = {
    now: () => 500,
    readCurrent: () => Promise.resolve(imp),
    listImps: () => Promise.resolve([imp]),
    isBusy: () => false,
    observe: () => ({ isFree: () => state.free, findRepair: () => null, end }),
    waitForRepair: (repair: Promise<void>) => repair,
    openGuest: (guest: typeof imp) => Promise.resolve({ imp: guest, dial: guest.id }),
    ask,
    repairImp,
    readCpuMs: () => Promise.resolve(320),
    forget: () => {},
    followers: [{ name: 'reader', follow }],
    logError,
  };

  return { imp, reading, state, deps, follow, ask, repairImp, logError, end, activity };
}

test('it shares one answer in order and names the follower that threw', async () => {
  const guest = { id: 'oak', vmId: 'first', state: 'running' };
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);
  const calls: string[] = [];

  const error = new Error('missing log');

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    followers: [
      {
        name: 'first',
        follow: (imp, seen) => {
          calls.push('first');
          ctx.follow(imp, seen);
          throw error;
        },
      },
      {
        name: 'second',
        follow: (imp, seen) => {
          calls.push('second');
          ctx.follow(imp, seen);
        },
      },
    ],
  });

  await loop.runCheck();

  expect(ctx.ask).toHaveBeenCalledTimes(1);
  expect(calls).toStrictEqual(['first', 'second']);
  expect(ctx.logError).toHaveBeenCalledWith(ctx.imp.id, 'first', error);

  expect(ctx.follow.mock.calls.map(([, seen]) => seen)).toStrictEqual(
    Array.from({ length: 2 }, () => ({
      kind: 'answered',
      reading: ctx.reading,
      cpuMs: 320,
      atMs: 500,
    })),
  );

  expect(ctx.activity.readLast(ctx.imp.id, 'first')).toBe(ctx.reading);
  expect(ctx.activity.readLast(ctx.imp.id, 'second')).toBeNull();
});

test('it clears the last answer on silence and gives followers no reading', async () => {
  const guest = { id: 'oak', vmId: 'first', state: 'running' };
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    ask: mock((): Promise<typeof ctx.reading | null> =>
      Promise.resolve(null),
    ).mockResolvedValueOnce(ctx.reading),
  });

  await loop.runCheck();
  await loop.runCheck();

  expect(ctx.follow).toHaveBeenLastCalledWith(ctx.imp, { kind: 'silent', cpuMs: 320, atMs: 500 });
  expect(ctx.activity.readLast(ctx.imp.id, ctx.imp.vmId)).toBeNull();
});

test('it skips a busy imp and a claimed builder without asking either', async () => {
  const guest = { id: 'oak', vmId: 'first', state: 'running' };
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);
  const builder = { ...ctx.imp, id: 'ash', claim: { isHidden: true, ownerMay: 'run' } };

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

test('it skips an imp with a visible claim and leaves out an imp a move hides', async () => {
  const guest = { id: 'oak', vmId: 'first', state: 'running' };
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);
  const leaving = { ...ctx.imp, id: 'ash', claim: { isHidden: false, ownerMay: 'keep' } };
  const arriving = { ...ctx.imp, id: 'elm', claim: { isHidden: true, ownerMay: 'keep' } };
  const gone = { ...ctx.imp, id: 'yew', claim: { isHidden: true, ownerMay: 'remove' } };

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    listImps: () => Promise.resolve([leaving, arriving, gone]),
  });

  await loop.runCheck();

  expect(ctx.ask).not.toHaveBeenCalled();
  expect(ctx.follow.mock.calls).toStrictEqual([[leaving, { kind: 'skipped' }]]);
});

test.each([
  { answered: true, reply: { tcpConnections: 0, sessions: [], inner: null } },
  { answered: false, reply: null },
])(
  'it skips a reading when a turn starts during the request (answered: $answered)',
  async (scenario) => {
    const guest = { id: 'oak', vmId: 'first', state: 'running' };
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
    expect(ctx.activity.readLast(ctx.imp.id, ctx.imp.vmId)).toBeNull();
    expect(ctx.repairImp).not.toHaveBeenCalled();
    expect(ctx.end).toHaveBeenCalledTimes(1);
  },
);

test('it repairs a dead VM without telling followers of a silence', async () => {
  const guest = { id: 'oak', vmId: 'first', state: 'running' };
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);
  const repairImp = mock(() => Promise.resolve({ ...ctx.imp, state: 'stopped' }));

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    ask: () => Promise.resolve(null),
    repairImp,
  });

  await loop.runCheck();

  expect(repairImp).toHaveBeenCalledWith(ctx.imp.id);
  expect(ctx.follow).not.toHaveBeenCalled();
});

test('it finishes other guests independently and waits for a slow one before the next pass', async () => {
  const guest = { id: 'oak', vmId: 'first', state: 'running' };
  const answer = { tcpConnections: 2, sessions: [], inner: { up: true, restarts: 1 } };
  const ctx = setupTest(guest, answer);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();

  const error = new Error('read failed');

  const fast = { ...ctx.imp, id: 'elm' };
  const listImps = mock(() => Promise.resolve([ctx.imp, fast, { ...ctx.imp, id: 'pine' }]));

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    listImps,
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
        follow: (imp: typeof ctx.imp, seen) => {
          ctx.follow(imp, seen);
          completed.resolve();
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
  const guest = { id: 'elm', vmId: 'first', state: 'running' };
  const answer = { tcpConnections: 1, sessions: [], inner: { up: true, restarts: 2 } };
  const ctx = setupTest(guest, answer);
  const active = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const readCurrent = mock(() => Promise.resolve(guest));

  const loop = ctx.activity.createLoop({
    ...ctx.deps,
    readCurrent,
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

  const premature = ctx.activity.readLast(guest.id, guest.vmId);

  ctx.state.free = true;

  active.resolve();

  await checking;

  expect(premature).toBeNull();
  expect(readCurrent).toHaveBeenCalledWith(guest.id);

  expect(ctx.follow).toHaveBeenCalledWith(guest, {
    kind: 'answered',
    reading: answer,
    cpuMs: 320,
    atMs: 500,
  });
});

test('it skips the result if the repair outlives the guest deadline', async () => {
  const guest = { id: 'elm', vmId: 'first', state: 'running' };
  const answer = { tcpConnections: 1, sessions: [], inner: { up: true, restarts: 2 } };
  const ctx = setupTest(guest, answer);
  const active = Promise.withResolvers<void>();
  const waitForRepair = mock(() => Promise.reject(new Error('expired')));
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
  expect(ctx.activity.readLast(guest.id, guest.vmId)).toBeNull();
});

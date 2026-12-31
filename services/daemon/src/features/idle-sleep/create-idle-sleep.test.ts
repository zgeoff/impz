import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { StopPart } from '../../core/life/stop/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';

interface Signs {
  readonly tcpConnections?: number;
  readonly cpuMs?: number;
}

async function setupTest(stopParts: readonly StopPart[] = []) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 0, 1),

    // the core lets a guest that just booted sleep, so only the test moves the clock
    env: { IMP_SLEEP_MIN_GUEST_UPTIME_MS: '0' },
    boundaries: { stopParts },
  });

  const idleSleep = harness.impd.idleSleep;

  invariant(idleSleep);

  await harness.createTestImage('base');

  const created = await createReadyImp(harness.client, { name: 'cedar' });

  const target = { kind: 'name', name: 'cedar' } as const;

  const readImp = async () => {
    const [imp] = await harness.impd.tableCore.readViewImps([created.id]);

    invariant(imp);

    return imp;
  };

  const followAnswer = async (signs: Signs) => {
    const seen = await readImp();

    await idleSleep.follow(seen, {
      kind: 'answered',
      cpuMs: signs.cpuMs ?? null,
      atMs: harness.now(),
      reading: { tcpConnections: signs.tcpConnections ?? 0 },
    });

    return readImp();
  };

  const followSilence = async () => {
    const seen = await readImp();

    await idleSleep.follow(seen, { kind: 'silent', cpuMs: null, atMs: harness.now() });

    return readImp();
  };

  const explain = async () => {
    const imp = await readImp();

    return idleSleep.explainAwake(imp);
  };

  // leases and holds reach idle sleep as this one time on the imp
  const setAwakeUntil = async (awakeUntilMs: number | null) => {
    const core = harness.impd.tableCore;
    const ask = { id: toTagged<ImpID>(created.id), by: 'impd' } as const;

    const written = await core.transact((trx) => core.imps.writeImp(trx, ask, { awakeUntilMs }));

    invariant(!isRefused(written));
  };

  // each opens one thing that keeps the imp awake, and returns what ends it
  const openers = {
    hold: async () => {
      await setAwakeUntil(harness.now() + 3_600_000);

      return () => setAwakeUntil(null);
    },
    exec: async () => {
      const guest = await harness.imps.openGuest(target, { countAs: 'exec', mode: 'wake' });

      return () => {
        guest.end();

        return Promise.resolve();
      };
    },
  };

  const replaceVM = async () => {
    await harness.imps.sleepImp(target);
    await harness.imps.wakeImp(target);

    return readImp();
  };

  // assigned, not spread: a spread reads the harness's parts once
  return Object.assign(harness, {
    idleSleep,
    target,
    readImp,
    followAnswer,
    followSilence,
    explain,
    openers,
    replaceVM,
  });
}

test.each([
  { use: 'a lease or a hold', open: 'hold' },
  { use: 'a connection through impd', open: 'exec' },
] as const)('it sleeps an imp 60 s after its last use, and not before: $use', async (row) => {
  const ctx = await setupTest();
  const close = await ctx.openers[row.open]();

  ctx.advance(300_000);

  const used = await ctx.followAnswer({});

  await close();

  ctx.advance(59_999);

  const waiting = await ctx.followAnswer({});

  ctx.advance(1);

  const left = await ctx.followAnswer({});

  expect([used.state, waiting.state, left.state]).toStrictEqual(['running', 'running', 'sleeping']);
});

test.each([
  { use: 'a TCP connection', signs: { cpuMs: 0, tcpConnections: 1 } },
  { use: 'a busy guest', signs: { cpuMs: 60_000 } },
])('it sleeps an imp 60 s after its last use, and not before: $use', async (row) => {
  const ctx = await setupTest();

  await ctx.followAnswer({ cpuMs: 0 });

  ctx.advance(300_000);

  const used = await ctx.followAnswer(row.signs);

  ctx.advance(59_999);

  const waiting = await ctx.followAnswer({ cpuMs: row.signs.cpuMs });

  ctx.advance(1);

  const left = await ctx.followAnswer({ cpuMs: row.signs.cpuMs });

  expect([used.state, waiting.state, left.state]).toStrictEqual(['running', 'running', 'sleeping']);
});

test.each(['hold', 'exec'] as const)(
  'it moves only the last active time at each look at an imp with an open %s',
  async (open) => {
    const ctx = await setupTest();

    await ctx.openers[open]();

    const before = await ctx.readImp();

    ctx.advance(300_000);

    const after = await ctx.followAnswer({});

    expect(after).toStrictEqual({ ...before, lastActiveAtMs: ctx.now() });
  },
);

test.each([
  { arrival: 'a request', open: 'exec' },
  { arrival: 'a lease or a hold', open: 'hold' },
] as const)('it gives way to $arrival that opened after the look', async (row) => {
  const ctx = await setupTest();

  ctx.advance(60_000);

  const seen = await ctx.readImp();

  await ctx.openers[row.open]();
  await ctx.idleSleep.follow(seen, { kind: 'silent', cpuMs: null, atMs: ctx.now() });

  const after = await ctx.readImp();
  const reason = await ctx.explain();

  expect(after.state).toBe('running');

  expect(reason).toStrictEqual({
    because: 'BUSY',
    message: 'It was in use when it was due to sleep.',
  });
});

test('it gives way to a request that opened after the look and also ended', async () => {
  const ctx = await setupTest();

  ctx.advance(60_000);

  const seen = await ctx.readImp();
  const close = await ctx.openers.exec();

  await close();

  await ctx.idleSleep.follow(seen, { kind: 'silent', cpuMs: null, atMs: ctx.now() });

  const after = await ctx.readImp();

  expect(after.state).toBe('running');
});

test('it compares CPU figures of one VM alone', async () => {
  const ctx = await setupTest();

  await ctx.followAnswer({ cpuMs: 0 });

  const woken = await ctx.replaceVM();

  ctx.advance(1000);

  const after = await ctx.followAnswer({ cpuMs: 1000 });

  expect(after.lastActiveAtMs).toBe(woken.lastActiveAtMs);
});

test('it sleeps a silent guest only after the whole time without a sign', async () => {
  const ctx = await setupTest();

  ctx.advance(300_000);

  await ctx.followAnswer({ tcpConnections: 1 });

  ctx.advance(59_999);

  const waiting = await ctx.followSilence();

  ctx.advance(1);

  const left = await ctx.followSilence();

  expect([waiting.state, left.state]).toStrictEqual(['running', 'sleeping']);
});

test('it leaves an imp alone when a look says nothing about its guest', async () => {
  const ctx = await setupTest();

  ctx.advance(300_000);

  const before = await ctx.readImp();

  await ctx.idleSleep.follow(before, { kind: 'skipped' });

  const after = await ctx.readImp();

  expect(after).toStrictEqual(before);
});

test('it tries again at the next look after a full disk, and says so in explain', async () => {
  const ctx = await setupTest();

  const freeBytes = ctx.diskUsage.availableBytes;

  ctx.advance(60_000);

  ctx.diskUsage.availableBytes = 0;

  const refused = await ctx.followSilence();
  const reason = await ctx.explain();

  ctx.diskUsage.availableBytes = freeBytes;

  const slept = await ctx.followSilence();

  expect([refused.state, slept.state]).toStrictEqual(['running', 'sleeping']);

  expect(reason).toStrictEqual({
    because: 'DISK_FULL',
    message: 'The disk has no room to save its memory. Free disk space.',
  });
});

test('it keeps an imp awake while a part objects, and explains with the part’s refusal', async () => {
  const ctx = await setupTest([
    {
      name: 'jobs',
      hookCodes: { stop: ['WORK_RUNNING'] },
      hooks: {
        beforeStop: (_imp, notice) => {
          const refusal = buildRefused('WORK_RUNNING', 'A job runs in it.');
          const answer = notice.how === 'ifUnused' ? refusal : null;

          return Promise.resolve(answer);
        },
      },
    },
  ]);

  ctx.advance(60_000);

  const after = await ctx.followSilence();
  const reason = await ctx.explain();

  expect(after.state).toBe('running');
  expect(reason).toStrictEqual({ because: 'WORK_RUNNING', message: 'A job runs in it.' });
});

test.each([
  {
    because: 'hold',
    message: 'A lease or a hold keeps it awake. It can sleep when the last one ends.',
  },
  { because: 'exec', message: 'A connection through impd is open, counted as exec.' },
] as const)('it says what keeps an imp awake: $because', async (row) => {
  const ctx = await setupTest();

  await ctx.openers[row.because]();
  await ctx.followAnswer({ tcpConnections: 1 });

  const reason = await ctx.explain();

  expect(reason).toStrictEqual({ because: row.because, message: row.message });
});

test.each([
  {
    because: 'tcp',
    signs: { cpuMs: 1000, tcpConnections: 1 },
    message: 'The guest has a TCP connection open.',
  },
  {
    because: 'cpu',
    signs: { cpuMs: 1000 },
    message: 'The guest used more than 10% of one core.',
  },
  {
    because: 'recent',
    signs: { cpuMs: 0 },
    message: 'It was in use a short time ago. It sleeps after 60 seconds without use.',
  },
])('it says what keeps an imp awake: $because', async (row) => {
  const ctx = await setupTest();

  await ctx.followAnswer({ cpuMs: 0 });

  ctx.advance(2000);

  await ctx.followAnswer(row.signs);

  const reason = await ctx.explain();

  expect(reason).toStrictEqual({ because: row.because, message: row.message });
});

test('it gives no old reason for a new VM', async () => {
  const ctx = await setupTest();

  await ctx.followAnswer({ tcpConnections: 1 });
  await ctx.replaceVM();

  const reason = await ctx.explain();

  expect(reason?.because).toBe('recent');
});

test('it gives no reason for an imp that is asleep', async () => {
  const ctx = await setupTest();

  await ctx.imps.sleepImp(ctx.target);

  const reason = await ctx.explain();

  expect(reason).toBeNull();
});

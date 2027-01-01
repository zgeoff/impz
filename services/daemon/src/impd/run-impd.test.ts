import { expect, mock, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readImpByName } from '../platform/db/list-imps';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { seedImpClaim } from '../test-utils/platform/seed-imp-claim';
import { IMPD_STARTUP_STEPS } from './impd-startup-steps';
import type { ImpdStartupStep } from './impd-startup-steps';
import { runImpd } from './run-impd';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const target = new EventTarget();
  const handlers = new Set<string>();

  const signals = {
    on: (name: string, handler: () => void) => {
      handlers.add(name);
      target.addEventListener(name, handler);
    },
    off: (name: string, handler: () => void) => {
      handlers.delete(name);
      target.removeEventListener(name, handler);
    },
    emit: (name: string) => target.dispatchEvent(new Event(name)),
  };

  const logs = captureImpdLogs();
  const observed: ImpdStartupStep[] = [];

  return { stack, signals, logs, observed, handlers };
}

test.each(
  IMPD_STARTUP_STEPS.flatMap((step) => {
    const sleep = ['long-work', 'claims', 'afterImps', 'open'].includes(step);

    return [
      { step, signal: 'SIGINT', next: 'SIGHUP', sleep },
      { step, signal: 'SIGTERM', next: 'SIGHUP', sleep },
      { step, signal: 'SIGHUP', next: 'SIGINT', sleep: false },
    ];
  }),
)('it ends the start after $step on $signal and ignores $next', async (scenario) => {
  const ctx = setupTest();

  const stop = () => {
    ctx.signals.emit(scenario.signal);
    ctx.signals.emit(scenario.next);
  };

  const callbacks = new Map([[scenario.step, stop]]);

  const code = await runImpd(ctx.signals, async (shutdown) => {
    const host = await startTestImpd(ctx.stack, {
      boundaries: {
        shutdown,
        onStartupStep: (step) => {
          ctx.observed.push(step);
          callbacks.get(step)?.();
        },
      },
    });

    return host.impd;
  });

  expect({
    code,
    observed: ctx.observed,
    sleeps: ctx.logs.filter((line) => line.includes('every imp asleep')).length,
    handlers: [...ctx.handlers],
  }).toStrictEqual({
    code: 0,
    observed: IMPD_STARTUP_STEPS.slice(0, IMPD_STARTUP_STEPS.indexOf(scenario.step) + 1),
    sleeps: Number(scenario.sleep),
    handlers: [],
  });
});

test.each(['SIGTERM', 'SIGINT'] as const)(
  'it sleeps a claimed VM when %s arrives during its startup recovery',
  async (signal) => {
    const ctx = setupTest();
    const booted = Promise.withResolvers<Awaited<ReturnType<typeof startTestImpd>>>();
    const recovered: { key: string; state: string }[] = [];

    const code = await runImpd(ctx.signals, async (shutdown) => {
      const host = await startTestImpd(ctx.stack, {
        boundaries: {
          shutdown,
          onStartupStep: (step) => {
            ctx.observed.push(step);
          },
          claimOwners: [
            {
              feature: 'fixture',
              recover: (imp, key) => {
                recovered.push({ key, state: imp.state });
                ctx.signals.emit(signal);
                ctx.signals.emit('SIGHUP');

                return Promise.resolve();
              },
            },
          ],
        },
      });

      booted.resolve(host);

      await host.createTestImage('ubuntu');

      const imp = await createReadyImp(host.client, { name: 'reed' });

      await seedImpClaim(host, imp.id, 'fixture');

      ctx.observed.length = 0;

      await host.restartImpd();

      throw new Error('Expected the signal during claim recovery to interrupt startup.');
    });

    expect(code).toBe(0);

    const host = await booted.promise;
    const stored = await readImpByName(host.db, 'reed');

    expect({
      observed: ctx.observed,
      recovered,
      state: stored?.state,
      ownerMay: stored?.claim?.ownerMay,
      vmID: stored?.vmId,
    }).toStrictEqual({
      observed: [
        'build',
        'check-list',
        'disks',
        'beforeImps',
        'networks',
        'cut-work',
        'match',
        'long-work',
        'claims',
      ],
      recovered: [{ key: 'leaving/t1', state: 'running' }],
      state: 'sleeping',
      ownerMay: 'keep',
      vmID: null,
    });
  },
);

test('it returns failure when shutdown cannot finish the sleep', async () => {
  const ctx = setupTest();
  const started = Promise.withResolvers<void>();
  const stop = mock(() => Promise.resolve({ isDone: false }));

  const running = runImpd(ctx.signals, () => {
    started.resolve();

    return Promise.resolve({ shutdown: stop });
  });

  await started.promise;

  ctx.signals.emit('SIGTERM');
  ctx.signals.emit('SIGHUP');

  const code = await running;

  expect(code).toBe(1);
  expect(stop).toHaveBeenCalledExactlyOnceWith({ sleepImps: true });
});

test('it still reports a startup failure if a signal arrives in the failing step', async () => {
  const ctx = setupTest();

  const running = runImpd(ctx.signals, () => {
    ctx.signals.emit('SIGTERM');

    return Promise.reject(new Error('host refused'));
  });

  await expect(running).rejects.toThrow('host refused');

  expect([...ctx.handlers]).toStrictEqual([]);
});

import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { toSettledResult } from '@zgeoff/std';
import { startRealTimer } from '../../platform/process/start-real-timer';
import type { StartTimer } from '../../platform/process/start-timer';
import { buildKillPoints } from '../platform/build-kill-points';
import type { StopAt } from '../platform/build-kill-points';

// A file operation can outlive its caller. It finishes when its last write settles or when
// it parks inside a nested call, such as a copy or a read from the other host.
export function createMoveLife(stopAt: StopAt, start: StartTimer = startRealTimer) {
  const points = buildKillPoints(stopAt);

  const pending = new Set<Promise<void>>();
  const owner = new AsyncLocalStorage<() => void>();
  const timers = new Set<() => void>();

  // A request races its deadline. A timer left running could wake a parked writer.
  const startTimer: StartTimer = (fire, durationMs) => {
    const cancel = start(() => {
      if (timers.delete(cancel) && !points.hasStopped()) {
        fire();
      }
    }, durationMs);

    if (points.hasStopped()) {
      cancel();
    } else {
      timers.add(cancel);
    }

    return () => {
      if (timers.delete(cancel)) {
        cancel();
      }
    };
  };

  const runFile = async <T>(work: () => Promise<T>): Promise<T> => {
    if (points.hasStopped()) {
      return points.runCall(work);
    }

    const finished = Promise.withResolvers<void>();

    const finish = () => {
      pending.delete(finished.promise);
      finished.resolve();
    };

    pending.add(finished.promise);

    const outcome = await toSettledResult(owner.run(finish, () => Promise.try(work)));

    finish();

    return points.runCall(() =>
      outcome.status === 'rejected'
        ? Promise.reject(outcome.reason)
        : Promise.resolve(outcome.value),
    );
  };

  // The outer file operation cannot continue if the nested call parks. The nested
  // operation still accounts for its own effects.
  const waitForCall = async <T>(call: Promise<T>): Promise<T> => {
    const finish = owner.getStore();

    if (finish !== undefined) {
      const result = await Promise.race([call.then(() => true), points.stopped]);

      if (result === undefined) {
        finish();

        return points.runCall(() => call);
      }
    }

    return call;
  };

  return {
    ...points,
    startTimer,
    ownsFile: () => owner.getStore() !== undefined,
    runCall: <T>(run: () => Promise<T>) => waitForCall(points.runCall(run)),
    wrapCall: <T>(method: string, run: () => Promise<T>) =>
      waitForCall(points.wrapCall(method, run)),
    wrapWrite: <T>(method: string, write: () => Promise<T>) =>
      waitForCall(
        points.wrapCall(method, (dead) => Promise.race([runFile(write), waitForDeath(dead)])),
      ),
    send: (send: () => Promise<Response>) =>
      waitForCall(
        points.wrapCall('fetch', (dead) => Promise.race([owner.exit(send), waitForDeath(dead)])),
      ),
    waitForFiles: async () => {
      await points.stopped;

      for (const cancel of timers) {
        cancel();
      }

      timers.clear();

      while (pending.size > 0) {
        await Promise.all(pending);
      }
    },
  };
}

async function waitForDeath(dead: AbortSignal): Promise<never> {
  if (!dead.aborted) {
    await once(dead, 'abort');
  }

  throw new Error('impd died in the middle of the call');
}

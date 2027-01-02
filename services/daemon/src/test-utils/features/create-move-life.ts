import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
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
    const finished = Promise.withResolvers<void>();

    const finish = () => {
      pending.delete(finished.promise);
      finished.resolve();
    };

    pending.add(finished.promise);

    try {
      return await owner.run(finish, work);
    } finally {
      finish();
    }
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
        points.wrapCall('fetch', async (dead) => {
          const sending = owner.exit(send);
          const death = waitForDeath(dead);

          const response = await Promise.race([sending, death]);

          // A failed read could retry on the restarted host. Park the dead receiver
          // even when its disk stage outlives the call that opened the file.
          return wrapResponse(response, (read) =>
            waitForCall(points.runCall(() => Promise.race([read(), death]))),
          );
        }),
      ),
    answer: async (respond: () => Promise<Response>) => {
      // The peer is alive. It needs a broken connection so it can retry.
      const answering = respond();
      const cut = waitForCut(points.stopped);

      const response = await Promise.race([answering, cut]);

      return wrapResponse(response, (read) => Promise.race([cut, read()]));
    },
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

function wrapResponse(
  response: Response,
  run: <T>(read: () => Promise<T>) => Promise<T>,
): Response {
  const sent: ReadableStream<Uint8Array> | null = response.body;

  if (sent === null) {
    return response;
  }

  const reader = sent.getReader();

  const body = new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        const next = await run(() => reader.read());

        if (next.done) {
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );

  return new Response(body, response);
}

async function waitForCut(stopped: Promise<void>): Promise<never> {
  await stopped;

  throw new Error('the connection was cut');
}

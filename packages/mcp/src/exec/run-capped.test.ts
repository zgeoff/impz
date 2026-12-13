import { expect, test } from 'bun:test';
import { buildStubAfter } from '../test-utils/build-stub-after';
import { runCapped } from './run-capped';

test.each(['connect', 'start'])(
  'it stops waiting during %s when the deadline passes',
  async (phase) => {
    const clock = buildStubAfter();
    const connection = Promise.withResolvers<void>();
    let closed = false;

    const run = runCapped(
      async () => {
        if (phase === 'connect') {
          await connection.promise;
        }

        return {
          started: new Promise<never>(() => {}),
          exit: new Promise<never>(() => {}),
          stdout: new Blob([]).stream(),
          stderr: new Blob([]).stream(),
          close: () => {
            closed = true;
          },
          write: async () => {},
          closeStdin: async () => {},
          resize: () => {},
          sendSignal: () => {},
        };
      },
      'studio',
      {
        argv: ['pwd'],
        timeoutMs: 42,
        maxOutputBytes: 128,
        headBytes: 64,
        signal: new AbortController().signal,
        killGraceMs: 20,
        after: clock.after,
      },
    );

    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    clock.fire(42);
    clock.fire(20);

    await expect(run).rejects.toThrow('Timed out');

    connection.resolve();

    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(closed).toBeTrue();
  },
);

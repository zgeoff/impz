import { expect, test } from 'bun:test';
import { buildStubAfter } from '../test-utils/build-stub-after';
import { readOutput, runCapped } from './run-capped';

test('it keeps a character split across stdout frames together when stderr arrives between them', async () => {
  const chunks: string[] = [];

  const push = (bytes: Uint8Array) => {
    chunks.push(new TextDecoder().decode(bytes));
  };

  const stdout = new TransformStream<Uint8Array, Uint8Array>();

  const writer = stdout.writable.getWriter();
  const reading = readOutput(stdout.readable, push, push);

  await writer.write(Uint8Array.of(240, 159));

  await readOutput(new Blob(['!']).stream(), push, push);

  await writer.write(Uint8Array.of(152, 128));
  await writer.close();

  await reading;

  expect(chunks.join('')).toBe('!😀');
});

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

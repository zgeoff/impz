import { expect, test } from 'bun:test';
import { runStreamed } from './run-streamed';

test('it hands each chunk of stdout to the callback and returns the exit code and stderr', async () => {
  const chunks: string[] = [];

  const result = await runStreamed(
    ['sh', '-c', 'printf hello; echo warn >&2; exit 2'],
    (chunk) => {
      chunks.push(new TextDecoder().decode(chunk));

      return Promise.resolve();
    },
    new AbortController().signal,
  );

  expect({ ...result, streamed: chunks.join('') }).toStrictEqual({
    exitCode: 2,
    stdout: '',
    stderr: 'warn\n',
    streamed: 'hello',
  });
});

test('it kills the command and rethrows when the callback throws', () => {
  expect(
    runStreamed(
      ['sh', '-c', 'echo a; sleep 10'],
      () => Promise.reject(new Error('sink full')),
      new AbortController().signal,
    ),
  ).rejects.toThrowWithMessage(Error, 'sink full');
});

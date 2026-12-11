import { expect, test } from 'bun:test';
import { toCheckedStream } from './to-checked-stream';

test('it passes the output of a command that exits zero', async () => {
  const body = toCheckedStream(() =>
    Promise.resolve({
      stdout: new Response('the whole output').body ?? new ReadableStream(),
      done: Promise.resolve(),
      stop: () => Promise.resolve(),
    }),
  );

  const text = await new Response(body).text();

  expect(text).toBe('the whole output');
});

test('it errors the body of a command that exits with a failure after its output', () => {
  const body = toCheckedStream(() =>
    Promise.resolve({
      stdout: new Response('a cut output').body ?? new ReadableStream(),
      done: Promise.reject(new Error('zfs send exited 1')),
      stop: () => Promise.resolve(),
    }),
  );

  expect(new Response(body).text()).rejects.toThrow('zfs send exited 1');
});

test('it starts the command only when the body is first read', async () => {
  const started: string[] = [];

  const body = toCheckedStream(() => {
    started.push('started');

    return Promise.resolve({
      stdout: new Response('output').body ?? new ReadableStream(),
      done: Promise.resolve(),
      stop: () => Promise.resolve(),
    });
  });

  const beforeRead = [...started];

  await new Response(body).text();

  expect({ beforeRead, afterRead: started }).toStrictEqual({
    beforeRead: [],
    afterRead: ['started'],
  });
});

test('it stops the command when the reader cancels the body after a read', async () => {
  const stopped: string[] = [];

  const body = toCheckedStream(() =>
    Promise.resolve({
      stdout: new Response('output').body ?? new ReadableStream(),
      done: new Promise<void>(() => {}),
      stop: () => {
        stopped.push('stopped');

        return Promise.resolve();
      },
    }),
  );

  const reader = body.getReader();

  await reader.read();
  await reader.cancel();

  expect(stopped).toStrictEqual(['stopped']);
});

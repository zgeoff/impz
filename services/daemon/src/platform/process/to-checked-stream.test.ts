import { expect, onTestFinished, test } from 'bun:test';
import { createStreamRunner } from '@impz/process-bun';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import type { StreamedCommand } from './command-runner';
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

test('it errors the body of a command that exits with a failure after its output', async () => {
  const body = toCheckedStream(() =>
    Promise.resolve({
      stdout: new Response('a cut output').body ?? new ReadableStream(),
      done: Promise.reject(new Error('zfs send exited 1')),
      stop: () => Promise.resolve(),
    }),
  );

  await expect(new Response(body).text()).rejects.toThrow('zfs send exited 1');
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

  // a stream made later pulls after any pull of the body would have run
  const laterPull = Promise.withResolvers<void>();

  const later = new ReadableStream({
    pull: () => {
      laterPull.resolve();
    },
  });

  onTestFinished(() => later.cancel());

  await laterPull.promise;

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

test('it stops a command whose handle arrives after the reader cancelled the body, before the cancel resolves', async () => {
  const stopped: string[] = [];
  const starting = Promise.withResolvers<void>();
  const opening = Promise.withResolvers<void>();

  const body = toCheckedStream(async () => {
    starting.resolve();

    await opening.promise;

    return {
      stdout: new ReadableStream<Uint8Array>(),
      done: new Promise<void>(() => {}),
      stop: () => {
        stopped.push('stopped');

        return Promise.resolve();
      },
    };
  });

  const reader = body.getReader();

  ignoreRejection(reader.read(), 'the cancel below ends this read');

  await starting.promise;

  const cancelling = reader.cancel();

  opening.resolve();

  await cancelling;

  expect(stopped).toStrictEqual(['stopped']);
});

test('it stops a running command at once when the reader cancels while its output is pending', async () => {
  const runner = createStreamRunner();
  const commands: StreamedCommand[] = [];

  const body = toCheckedStream(() => {
    const command = runner.readFrom(['sleep', '30']);

    commands.push(command);

    onTestFinished(() => command.stop());

    return Promise.resolve(command);
  });

  const reader = body.getReader();
  const reading = reader.read();

  await waitFor(() => {
    expect(commands).toBeArrayOfSize(1);
  });

  await reader.cancel();

  const read = await reading;

  expect(read).toStrictEqual({ done: true, value: undefined });

  await expect(commands[0]?.done).resolves.toBeUndefined();
});

test('it stops the command when cancelling its output rejects', async () => {
  const stopped: string[] = [];

  const body = toCheckedStream(() =>
    Promise.resolve({
      stdout: new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(new Uint8Array(4));
        },
        cancel: () => Promise.reject(new Error('the pipe is gone')),
      }),
      done: new Promise<void>(() => {}),
      stop: () => {
        stopped.push('stopped');

        return Promise.resolve();
      },
    }),
  );

  const reader = body.getReader();

  await reader.read();
  await Promise.allSettled([reader.cancel()]);

  expect(stopped).toStrictEqual(['stopped']);
});

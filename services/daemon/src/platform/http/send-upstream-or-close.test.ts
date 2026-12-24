import { expect, mock, test } from 'bun:test';
import { sendUpstreamOrClose } from './send-upstream-or-close';

function setupTest() {
  return {
    close: mock<(code?: number, reason?: string) => void>(),
    send: mock<(message: string | Bun.BufferSource | Blob) => void>(),
    terminate: mock<() => void>(),
  };
}

test('it passes a message on while the queue is below the limit', () => {
  const ctx = setupTest();

  const isSent = sendUpstreamOrClose(
    { close: ctx.close },
    { bufferedAmount: 99, send: ctx.send, terminate: ctx.terminate },
    'hello',
    100,
  );

  expect({
    isSent,
    sends: ctx.send.mock.calls,
    closes: ctx.close.mock.calls,
    terminates: ctx.terminate.mock.calls,
  }).toStrictEqual({ isSent: true, sends: [['hello']], closes: [], terminates: [] });
});

test('it closes the client with 1013 and terminates the upstream once the queue is at the limit', () => {
  const ctx = setupTest();

  const isSent = sendUpstreamOrClose(
    { close: ctx.close },
    { bufferedAmount: 100, send: ctx.send, terminate: ctx.terminate },
    'hello',
    100,
  );

  expect({
    isSent,
    sends: ctx.send.mock.calls,
    closes: ctx.close.mock.calls,
    terminates: ctx.terminate.mock.calls,
  }).toStrictEqual({
    isSent: false,
    sends: [],
    closes: [[1013, 'the service fell behind']],
    terminates: [[]],
  });
});

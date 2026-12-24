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

  expect(isSent).toBeTrue();
  expect(ctx.send).toHaveBeenCalledExactlyOnceWith('hello');
  expect(ctx.close).not.toHaveBeenCalled();
  expect(ctx.terminate).not.toHaveBeenCalled();
});

test('it closes the client with 1013 and terminates the upstream once the queue is at the limit', () => {
  const ctx = setupTest();

  const isSent = sendUpstreamOrClose(
    { close: ctx.close },
    { bufferedAmount: 100, send: ctx.send, terminate: ctx.terminate },
    'hello',
    100,
  );

  expect(isSent).toBeFalse();
  expect(ctx.send).not.toHaveBeenCalled();
  expect(ctx.close).toHaveBeenCalledExactlyOnceWith(1013, 'the service fell behind');
  expect(ctx.terminate).toHaveBeenCalledTimes(1);
});

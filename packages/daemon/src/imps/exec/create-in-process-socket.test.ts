import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing/wait-for';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createInProcessSocket } from './create-in-process-socket';

function setupTest() {
  return { logs: captureImpdLogs() };
}

test('it closes the socket as unauthorized when its accept refuses', async () => {
  const closed = Promise.withResolvers<{ code: number; reason: string }>();
  const socket = createInProcessSocket(() => null);

  socket.addEventListener('close', (event) => {
    if (event instanceof CloseEvent) {
      closed.resolve({ code: event.code, reason: event.reason });
    }
  });

  const result = await closed.promise;

  expect(result).toStrictEqual({ code: 1008, reason: 'unauthorized' });
});

test('it closes the socket as unauthorized and logs why when its accept throws', async () => {
  const ctx = setupTest();
  const closed = Promise.withResolvers<{ code: number; reason: string }>();
  const socket = createInProcessSocket(() => Promise.reject(new Error('database is locked')));

  socket.addEventListener('close', (event) => {
    if (event instanceof CloseEvent) {
      closed.resolve({ code: event.code, reason: event.reason });
    }
  });

  const result = await closed.promise;

  expect(result).toStrictEqual({ code: 1008, reason: 'unauthorized' });

  await waitFor(() => {
    expect(ctx.logs).toContain(
      'ERROR impd.api refused an exec socket, as its accept failed: database is locked',
    );
  });
});

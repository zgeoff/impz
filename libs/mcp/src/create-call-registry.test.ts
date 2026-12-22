import { expect, mock, test } from 'bun:test';
import { setImmediate } from 'node:timers/promises';
import type { Transport } from '@modelcontextprotocol/server';
import { createCallRegistry } from './create-call-registry';

test('it goes on when the client hangs up before the answer to a duplicate request', async () => {
  const send = mock(() => Promise.reject(new Error('the client hung up')));

  const inner: Transport = {
    start: () => Promise.resolve(),
    send,
    close: () => Promise.resolve(),
  };

  const onmessage = mock<NonNullable<Transport['onmessage']>>();

  Object.assign(createCallRegistry().createGate(inner), { onmessage });

  const call = {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'imp_list', arguments: {} },
  } as const;

  inner.onmessage?.(call);
  inner.onmessage?.(call);

  // bun fails the test on a rejection that nothing handled by now
  await setImmediate();

  expect(send).toHaveBeenCalledOnce();
  expect(onmessage).toHaveBeenCalledOnce();
});

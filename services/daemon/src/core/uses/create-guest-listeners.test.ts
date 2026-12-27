import { expect, mock, test } from 'bun:test';
import { createGuestListeners } from './create-guest-listeners';

test('it refuses an old listener when the replacement VM reuses the same listener ID', () => {
  const listeners = createGuestListeners();
  const first = { id: 'ridge', vmId: 'former' };
  const next = { id: 'ridge', vmId: 'later' };
  const old = listeners.register(first, { id: 'reuse', close: () => {} });
  const current = listeners.register(next, { id: 'reuse', close: () => {} });

  expect(() => listeners.requireListener(next, old.id)).toThrow(
    'the listener is gone from this guest',
  );

  expect(listeners.requireListener(next, current.id)).toBe('reuse');
});

test('it refuses queued clients when the listener has since closed', () => {
  const listeners = createGuestListeners();
  const guest = { id: 'harbor', vmId: 'reef' };
  const close = mock(() => {});
  const item = listeners.register(guest, { id: 'forward', close });

  item.close();
  item.close();

  expect(close).toHaveBeenCalledTimes(1);

  expect(() => listeners.requireListener(guest, item.id)).toThrow(
    'the listener is gone from this guest',
  );
});

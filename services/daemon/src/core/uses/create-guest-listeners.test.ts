import { expect, mock, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../tables/types';
import { createGuestListeners } from './create-guest-listeners';

test('it finds no listener of an old VM whose ID the replacement VM gives again', () => {
  const listeners = createGuestListeners();
  const id = toTagged<ImpID>('ridge');
  const next = { id, vmID: 'later' };
  const old = listeners.register({ id, vmID: 'former' }, { id: 'reuse', close: () => {} });
  const current = listeners.register(next, { id: 'reuse', close: () => {} });

  expect({
    old: listeners.findListenerID(next, old.id),
    current: listeners.findListenerID(next, current.id),
  }).toStrictEqual({ old: null, current: 'reuse' });
});

test('it finds no listener for queued clients once it has closed, and closes it once', () => {
  const listeners = createGuestListeners();
  const guest = { id: toTagged<ImpID>('harbor'), vmID: 'reef' };
  const close = mock(() => {});
  const item = listeners.register(guest, { id: 'forward', close });

  item.close();
  item.close();

  expect(listeners.findListenerID(guest, item.id)).toBeNull();
  expect(close).toHaveBeenCalledTimes(1);
});

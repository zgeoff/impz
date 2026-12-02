import { expect, test } from 'bun:test';
import { buildMockSlotLease } from './build-mock-slot-lease';

test('it builds an open host-tap lease on slot 0', () => {
  expect(buildMockSlotLease()).toMatchObject({
    slot: 0,
    state: 'open',
    outsideIp: '10.66.0.2',
    attachment: { kind: 'host-tap', tap: 'imp0' },
  });
});

test('it takes an override', () => {
  expect(buildMockSlotLease({ state: 'retiring' }).state).toBe('retiring');
});

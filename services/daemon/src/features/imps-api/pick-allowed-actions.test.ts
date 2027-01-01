import { expect, test } from 'bun:test';
import { pickAllowedActions } from './pick-allowed-actions';

test.each([
  ['creating', ['remove']],
  ['running', ['use', 'sleep', 'stop', 'update', 'copy', 'remove']],
  ['sleeping', ['use', 'start', 'stop', 'update', 'copy', 'remove']],
  ['stopped', ['use', 'start', 'update', 'copy', 'remove']],
  ['error', ['use', 'start', 'stop', 'update', 'copy', 'remove']],
] as const)('it lists what a caller with every right may do with a %s imp', (state, actions) => {
  expect(
    pickAllowedActions({ state, isClaimed: false, isParked: false }, () => true),
  ).toStrictEqual([...actions]);
});

test.each([
  ['exec', ['use', 'sleep', 'stop']],
  ['manage', ['update', 'remove']],
  ['copy', ['copy']],
] as const)(
  'it lists the actions that need %s for a caller with that right alone',
  (right, actions) => {
    expect(
      pickAllowedActions(
        { state: 'running', isClaimed: false, isParked: false },
        (need) => need === right,
      ),
    ).toStrictEqual([...actions]);
  },
);

test('it allows only a removal for an imp with parked work', () => {
  expect(
    pickAllowedActions({ state: 'stopped', isClaimed: false, isParked: true }, () => true),
  ).toStrictEqual(['remove']);
});

test('it allows nothing for a claimed imp', () => {
  expect(
    pickAllowedActions({ state: 'running', isClaimed: true, isParked: false }, () => true),
  ).toStrictEqual([]);
});

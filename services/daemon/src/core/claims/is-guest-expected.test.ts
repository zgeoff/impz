import { expect, test } from 'bun:test';
import { isGuestExpected } from './is-guest-expected';

test('it expects a guest of an imp that nobody claims', () => {
  expect(isGuestExpected(undefined)).toBeTrue();
});

test.each([
  { ownerMay: 'keep', isHidden: false, expected: true },
  { ownerMay: 'run', isHidden: true, expected: true },
  { ownerMay: 'keep', isHidden: true, expected: false },
  { ownerMay: 'remove', isHidden: true, expected: false },
] as const)(
  'it answers $expected for a claim with ownerMay $ownerMay and isHidden $isHidden',
  (row) => {
    const refusal = { kind: 'refused', code: 'MOVING', message: 'The owner holds it.' } as const;
    const claim = { ownerMay: row.ownerMay, isHidden: row.isHidden, refusal };

    expect(isGuestExpected(claim)).toBe(row.expected);
  },
);

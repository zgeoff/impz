import { expect, test } from 'bun:test';
import { pickCommittingStep } from './pick-committing-step';

function setupTest() {
  return {
    claim: {
      claimId: 'claim-1',
      hostname: 'forked',
      machineId: 'ab'.repeat(16),
      isHostKeyReset: false,
    },
  };
}

test.each([
  { name: 'no claim', hasClaim: false, expected: 'waitForGuest' },
  { name: 'a claim', hasClaim: true, expected: 'claimGuest' },
] as const)('#pickCommittingStep answers $expected for $name', (row) => {
  const ctx = setupTest();
  const claim = row.hasClaim ? ctx.claim : null;

  expect(pickCommittingStep(claim)).toBe(row.expected);
});

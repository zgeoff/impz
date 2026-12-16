import { expect, test } from 'bun:test';
import { pickClaimRefusal } from './pick-claim-refusal';

function setupTest() {
  return {
    claim: {
      kind: 'reidentify' as const,
      claimId: 'claim-1',
      hostname: 'forked',
      machineId: 'ab'.repeat(16),
      isHostKeyReset: false,
    },
  };
}

test.each([
  { name: 'a claim with a claiming lease', hasClaim: true, state: 'claiming', expected: null },
  { name: 'no claim with an open lease', hasClaim: false, state: 'open', expected: null },
  {
    name: 'a claim with an open lease',
    hasClaim: true,
    state: 'open',
    expected: 'a wake with a claim needs a claiming lease, and the lease of slot 3 is open',
  },
  {
    name: 'no claim with a claiming lease',
    hasClaim: false,
    state: 'claiming',
    expected: 'a wake with no claim cannot attach to the claiming lease of slot 3',
  },
] as const)('#pickClaimRefusal answers $expected for $name', (row) => {
  const ctx = setupTest();
  const claim = row.hasClaim ? ctx.claim : null;

  expect(pickClaimRefusal(claim, { state: row.state, slot: 3 })).toBe(row.expected);
});

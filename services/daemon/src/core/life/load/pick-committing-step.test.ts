import { expect, test } from 'bun:test';
import type { GuestClaim } from '../../../vm/runtime/wake-params';
import { pickCommittingStep } from './pick-committing-step';
import type { CommittingStep } from './pick-committing-step';

test.each<{ name: string; claim: GuestClaim | null; expected: CommittingStep }>([
  { name: 'no claim', claim: null, expected: 'waitForGuest' },
  {
    name: 'a reidentify claim',
    claim: {
      kind: 'reidentify',
      claimId: 'claim-1',
      hostname: 'forked',
      machineId: 'ab'.repeat(16),
      isHostKeyReset: false,
    },
    expected: 'claimGuest',
  },
  {
    name: 'a template claim',
    claim: { kind: 'template', hostname: 'fresh', dns: ['1.1.1.1'], isIdentityReset: false },
    expected: 'none',
  },
])('#pickCommittingStep answers $expected for $name', (row) => {
  expect(pickCommittingStep(row.claim)).toBe(row.expected);
});

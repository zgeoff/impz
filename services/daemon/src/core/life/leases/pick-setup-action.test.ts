import { expect, test } from 'bun:test';
import { buildMockSlotLease } from '../../../test-utils/host-net/build-mock-slot-lease';
import { pickSetupAction } from './pick-setup-action';

function setupTest() {
  const lease = buildMockSlotLease();

  return {
    claim: { slot: 0, impId: 'imp-a', link: lease.link, state: 'open' as const },
    build: buildMockSlotLease,
  };
}

test('#pickSetupAction writes a lease for a free slot', () => {
  const ctx = setupTest();

  expect(pickSetupAction({ claim: ctx.claim, bySlot: null, byImp: null })).toStrictEqual({
    kind: 'write',
  });
});

test.each([
  { name: 'an open lease for an open claim', held: 'open', asked: 'open' },
  { name: 'a claiming lease for a claiming claim', held: 'claiming', asked: 'claiming' },
] as const)('#pickSetupAction reuses $name of the same imp', (row) => {
  const ctx = setupTest();
  const lease = ctx.build({ state: row.held });

  const action = pickSetupAction({
    claim: { ...ctx.claim, state: row.asked },
    bySlot: lease,
    byImp: lease,
  });

  expect(action).toStrictEqual({ kind: 'reuse', lease });
});

test.each([
  {
    name: 'a claiming claim over an open lease',
    held: 'open',
    asked: 'claiming',
    reason: 'the lease of slot 0 is open, and the claim asks for claiming',
  },
  {
    name: 'an open claim over a claiming lease',
    held: 'claiming',
    asked: 'open',
    reason: 'the lease of slot 0 is claiming, and the claim asks for open',
  },
] as const)('#pickSetupAction refuses $name and names both states', (row) => {
  const ctx = setupTest();
  const lease = ctx.build({ state: row.held });

  const action = pickSetupAction({
    claim: { ...ctx.claim, state: row.asked },
    bySlot: lease,
    byImp: lease,
  });

  expect(action).toStrictEqual({ kind: 'refuse', reason: row.reason });
});

test('#pickSetupAction refuses a slot that the lease of another imp holds', () => {
  const ctx = setupTest();

  const action = pickSetupAction({
    claim: ctx.claim,
    bySlot: ctx.build({ impId: 'imp-b' }),
    byImp: null,
  });

  expect(action).toStrictEqual({
    kind: 'refuse',
    reason: 'slot 0 is held by the lease of imp imp-b',
  });
});

test('#pickSetupAction refuses the retiring lease of the same imp', () => {
  const ctx = setupTest();
  const lease = ctx.build({ state: 'retiring' });

  expect(pickSetupAction({ claim: ctx.claim, bySlot: lease, byImp: lease })).toStrictEqual({
    kind: 'refuse',
    reason: 'the lease of slot 0 is retiring',
  });
});

test('#pickSetupAction refuses an imp that holds another slot', () => {
  const ctx = setupTest();

  const action = pickSetupAction({
    claim: ctx.claim,
    bySlot: null,
    byImp: ctx.build({ slot: 3 }),
  });

  expect(action).toStrictEqual({
    kind: 'refuse',
    reason: 'imp imp-a holds slot 3, not 0',
  });
});

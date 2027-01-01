import type { SlotLease } from '../../drivers/network/slot-lease';
import type { SlotClaim } from './types';

export type SetupAction =
  | { readonly kind: 'write' }
  | { readonly kind: 'reuse'; readonly lease: SlotLease }
  | { readonly kind: 'refuse'; readonly reason: string };

interface SetupFacts {
  readonly claim: Readonly<SlotClaim>;

  // the lease row of the claim's slot
  readonly bySlot: SlotLease | null;

  // the lease row of the claim's imp, in any slot
  readonly byImp: SlotLease | null;
}

export function pickSetupAction(facts: Readonly<SetupFacts>): SetupAction {
  if (facts.bySlot === null) {
    return facts.byImp === null
      ? { kind: 'write' }
      : {
          kind: 'refuse',
          reason: `imp ${facts.claim.impId} holds slot ${String(facts.byImp.slot)}, not ${String(facts.claim.slot)}`,
        };
  }

  if (facts.bySlot.impId !== facts.claim.impId) {
    return {
      kind: 'refuse',
      reason: `slot ${String(facts.claim.slot)} is held by the lease of imp ${facts.bySlot.impId}`,
    };
  }

  if (facts.bySlot.state === 'retiring') {
    return {
      kind: 'refuse',
      reason: `the lease of slot ${String(facts.claim.slot)} is retiring`,
    };
  }

  if (facts.bySlot.state !== facts.claim.state) {
    return {
      kind: 'refuse',
      reason: `the lease of slot ${String(facts.claim.slot)} is ${facts.bySlot.state}, and the claim asks for ${facts.claim.state}`,
    };
  }

  return { kind: 'reuse', lease: facts.bySlot };
}

import type { SlotLease } from '../../drivers/network/slot-lease';

interface LeaseHolder {
  readonly impId: string;
  readonly slot: number;

  // null in the params of an operation that an older impd stored
  readonly leaseId: string | null;
}

export type StepLeasePick =
  | { readonly kind: 'use'; readonly lease: SlotLease }
  | { readonly kind: 'lost'; readonly detail: string };

// Whether the lease that a step read is the one its operation holds. The caller reads the row by
// the params' lease ID, or by slot when the params carry none.
export function pickStepLease(
  params: Readonly<LeaseHolder>,
  lease: Readonly<SlotLease> | null,
): StepLeasePick {
  const named = params.leaseId === null ? `slot ${params.slot}` : `lease ${params.leaseId}`;

  if (lease === null) {
    return { kind: 'lost', detail: `${named} of imp ${params.impId} is gone` };
  }

  if (lease.state === 'retiring') {
    return { kind: 'lost', detail: `${named} of imp ${params.impId} is retiring` };
  }

  if (lease.impId !== params.impId || lease.slot !== params.slot) {
    return {
      kind: 'lost',
      detail: `${named} is held by imp ${lease.impId} at slot ${lease.slot}, not imp ${params.impId} at slot ${params.slot}`,
    };
  }

  return { kind: 'use', lease };
}

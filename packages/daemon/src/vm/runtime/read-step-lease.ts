import type { SlotLease } from '../../platform/db/slot-lease';
import { LeaseLostError } from './lease-lost-error';
import { pickStepLease } from './pick-step-lease';

export type ReadLease = (
  by: { readonly leaseId: string } | { readonly slot: number },
) => Promise<SlotLease | null>;

// The lease that a boot or wake step attaches its VM to. It fails when the lease is no longer the
// operation's.
export async function readStepLease(
  readLease: ReadLease,
  params: Readonly<{ impId: string; slot: number; leaseId: string | null }>,
): Promise<SlotLease> {
  const by = params.leaseId === null ? { slot: params.slot } : { leaseId: params.leaseId };

  const lease = await readLease(by);

  const pick = pickStepLease(params, lease);

  if (pick.kind === 'lost') {
    throw new LeaseLostError(pick.detail);
  }

  return pick.lease;
}

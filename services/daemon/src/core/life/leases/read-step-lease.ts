import { getErrorMessage } from '@impz/shared';
import type { SlotLease } from '../../drivers/network/slot-lease';
import { LeaseLostError } from './lease-lost-error';
import { pickStepLease } from './pick-step-lease';

export type ReadLease = (
  by: { readonly leaseId: string } | { readonly slot: number },
) => Promise<SlotLease | null>;

// The lease that a boot or wake step attaches its VM to. It fails when the lease is no longer the
// operation's, or cannot be read: a step that cannot tell leaves the memory alone.
export async function readStepLease(
  readLease: ReadLease,
  params: Readonly<{ impId: string; slot: number; leaseId: string | null }>,
): Promise<SlotLease> {
  const by = params.leaseId === null ? { slot: params.slot } : { leaseId: params.leaseId };

  const lease = await readLease(by).catch((error: unknown) => {
    throw new LeaseLostError(
      `the lease of imp ${params.impId} could not be read: ${getErrorMessage(error)}`,
      {
        cause: error,
      },
    );
  });

  const pick = pickStepLease(params, lease);

  if (pick.kind === 'lost') {
    throw new LeaseLostError(pick.detail);
  }

  return pick.lease;
}

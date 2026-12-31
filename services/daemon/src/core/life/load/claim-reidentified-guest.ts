import type { StepContext, StepOutput } from '@impz/durable';
import invariant from 'tiny-invariant';
import type * as z from 'zod';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { createMarks } from '../../../platform/process/create-marks';
import type { SeenGuestSchema, WakeParams } from '../../../vm/runtime/wake-params';
import { WrongGuestError } from '../../../vm/runtime/wrong-guest-error';
import { readStepLease } from '../leases/read-step-lease';
import { pickClaimOutcome } from './pick-claim-outcome';
import type { WakeOperationDeps } from './types';
import { writeClaimedGuest } from './write-claimed-guest';

// the agent asks for at least 32 bytes of seed
const CLAIM_SEED_BYTES = 64;

interface ReidentifyClaimDeps extends Pick<
  WakeOperationDeps,
  'findCalls' | 'findVMs' | 'now' | 'openLease' | 'readLease'
> {
  // what the wait for the guest left in its undo record
  readonly readSeenGuest: (operationId: string) => Promise<z.infer<typeof SeenGuestSchema>>;
  readonly timer: ReturnType<typeof createMarks>;
}

// The reidentify branch of the claim step: gives the woken guest its new identity, opens its lease
// and commits the row. A restart reruns it: the agent answers a repeat of a claim ID with its first
// answer, and opening an open lease is a no-op.
export async function claimReidentifiedGuest(
  deps: Readonly<ReidentifyClaimDeps>,
  ctx: StepContext<WakeParams>,
): Promise<StepOutput<ImpTransaction>> {
  const params = ctx.params;
  const claim = params.claim;

  invariant(claim?.kind === 'reidentify', 'a claim wake carries a reidentify claim');

  const calls = deps.findCalls();

  // A VM with no grant is one that this impd found running, so no part has agreed to its start yet.
  if (!calls.hasGrant(params.vmId)) {
    await calls.requireStart(params.impId, ctx.signal);
  }

  const lease = await readStepLease(deps.readLease, params);
  const seen = await deps.readSeenGuest(ctx.operationId);

  const reidentified = await deps.findVMs().claimGuest(params, {
    claimId: claim.claimId,
    hostname: claim.hostname,
    machineId: claim.machineId,
    isHostKeyReset: claim.isHostKeyReset,
    seed: crypto.getRandomValues(new Uint8Array(CLAIM_SEED_BYTES)),
  });

  const outcome = pickClaimOutcome({ seenBootId: seen.bootId, ...reidentified });

  if (outcome.kind === 'wrong-guest') {
    throw new WrongGuestError(outcome.detail);
  }

  // before the lease opens, so an undo shuts a lease that this step opened
  await ctx.writeUndo({});

  // a release that won after the read above is a lost lease, which leaves the memory alone
  await deps.openLease(lease).catch(async (error: unknown) => {
    await readStepLease(deps.readLease, params);

    throw error;
  });

  deps.timer.setMark('claim');

  const marks = { ...deps.timer.marks };

  return {
    result: {
      firecrackerVersion: seen.firecrackerVersion,
      agentVersion: seen.agentVersion,
      bootId: outcome.bootId,
    },
    write: (trx) =>
      writeClaimedGuest(trx, {
        params,
        at: deps.now(),
        firecrackerVersion: seen.firecrackerVersion,
        marks,
        bootId: outcome.bootId,
      }),
  };
}

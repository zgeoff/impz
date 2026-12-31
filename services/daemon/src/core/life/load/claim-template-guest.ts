import type { StepContext, StepOutput } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { createMarks } from '../../../platform/process/create-marks';
import type { WakeParams } from '../../../vm/runtime/wake-params';
import { readStepLease } from '../leases/read-step-lease';
import type { WakeOperationDeps } from './types';

// the agent asks for at least 32 bytes of seed
const CLAIM_SEED_BYTES = 64;

interface TemplateClaimDeps extends Pick<
  WakeOperationDeps,
  'awaitDisk' | 'findVMs' | 'openLease' | 'readLease'
> {
  readonly timer: ReturnType<typeof createMarks>;
}

// The template branch of the claim step: gives the parked agent the imp's disk and identity, then
// opens the lease when the claim answers, before the wait for the claimed agent: from then on the
// guest starts its services, and a closed lease would drop their first packets.
export async function claimTemplateGuest(
  deps: Readonly<TemplateClaimDeps>,
  ctx: StepContext<WakeParams>,
): Promise<StepOutput<ImpTransaction>> {
  const params = ctx.params;
  const claim = params.claim;

  invariant(claim?.kind === 'template', 'a template restore carries a template claim');

  const vms = deps.findVMs();
  const timer = deps.timer;

  const lease = await readStepLease(deps.readLease, params);
  const diskBytes = await deps.awaitDisk(params.impId);

  timer.setMark('disk');

  const timings = await vms.claimParkedGuest(params, {
    claim: {
      id: params.impId,
      hostname: claim.hostname,
      ip: lease.link.ip,
      gw: lease.link.gateway,
      ip6: lease.link.ip6,
      gw6: lease.link.gateway6,
      dns: claim.dns,
      mac: lease.link.mac,
      seed: crypto.getRandomValues(new Uint8Array(CLAIM_SEED_BYTES)),
      isIdentityReset: claim.isIdentityReset,
    },
    diskBytes,
  });

  timer.addMarks(timings);

  // before the lease opens, so an undo shuts a lease that this step opened
  await ctx.writeUndo({});

  // a release that won after the read above is a lost lease, which boots no kernel
  await deps.openLease(lease).catch(async (error: unknown) => {
    await readStepLease(deps.readLease, params);

    throw error;
  });

  const claimed = await vms.waitForClaimedGuest(params);

  timer.addMarks(claimed.timings);

  return {
    result: {
      firecrackerVersion: claimed.firecrackerVersion,
      agentVersion: claimed.agentVersion,
      bootId: claimed.bootId ?? null,
      guestSteps: claimed.guestSteps ?? null,
      identityReset: claimed.identityReset ?? null,
    },
  };
}

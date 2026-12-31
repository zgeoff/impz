import { releaseRetiringLeases } from '../../core/life/leases/release-retiring-leases';
import { pickNetnsRefusal } from '../../host-net/leases/pick-netns-refusal';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { readOpenWakes } from '../../vm/runtime/read-open-wakes';
import { collectWakeLeases } from './collect-wake-leases';
import type { ImpHost, ImpVms } from './imp-context';

// Gives every imp its lease, and resumes each release that a restart cut.
export async function resumeSlotLeases(context: ImpVms): Promise<void> {
  const logger = getImpdLogger('imps');

  const written = await context.guestNetwork.writeMissingLeases();

  if (written > 0) {
    logger.info('wrote {written} slot lease(s) for imps from before leases', {
      written: String(written),
    });
  }

  const resumed = await releaseRetiringLeases(context.guestNetwork);

  for (const failure of resumed.failures) {
    logger.warning('a slot release is still unfinished, and its slot stays taken: {failure}', {
      failure,
    });
  }
}

// Runs before impd resumes any operation: with namespaces on, a recovered wake needs its guest's
// namespace, so every lease has its devices first. With them off, only the cut wakes' taps come
// back now; the others wait for the reconcile, which stops the imps whose VMs are gone first.
export async function restoreNetworkEarly(context: ImpHost & ImpVms): Promise<void> {
  await requireNetnsLeasesRunnable(context);

  if (context.config.guestNetns === null) {
    await restoreWakeTaps(context);

    return;
  }

  await resumeSlotLeases(context);

  await context.guestNetwork.ensureSlots();
}

// With namespaces off, a container restart took the host tap that a cut wake's snapshot names, and
// the wake's load needs it before the reconcile, which only restores the taps of running imps.
async function restoreWakeTaps(context: ImpHost & ImpVms): Promise<void> {
  const wakes = await readOpenWakes(context.db);
  const leases = await listSlotLeases(context.db);

  for (const lease of collectWakeLeases(wakes, leases)) {
    // a tap that cannot be made fails only that wake, at its load; the other operations still resume
    try {
      await context.guestNetwork.setupSlot({
        slot: lease.slot,
        impId: lease.impId,
        link: lease.link,
        state: 'open',
      });
    } catch (error) {
      getImpdLogger('imps').warning(
        'the tap of slot {slot} could not be made for its cut wake: {error}',
        {
          slot: String(lease.slot),
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }
}

// Fails when a lease holds a namespace that this impd, with namespaces off, cannot run.
async function requireNetnsLeasesRunnable(context: ImpHost & ImpVms): Promise<void> {
  const held = await listSlotLeases(context.db);

  const refusal = pickNetnsRefusal(context.config.guestNetns !== null, held);

  if (refusal !== null) {
    throw new Error(refusal);
  }
}

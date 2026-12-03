import { pickNetnsRefusal } from '../../host-net/leases/pick-netns-refusal';
import { releaseRetiringLeases } from '../../host-net/leases/release-retiring-leases';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpHost, ImpVms } from './imp-context';

// Fails when a lease holds a namespace that this impd, with namespaces off, cannot run.
export async function requireNetnsLeasesRunnable(context: ImpHost & ImpVms): Promise<void> {
  const held = await listSlotLeases(context.db);

  const refusal = pickNetnsRefusal(context.config.guestNetns !== null, held);

  if (refusal !== null) {
    throw new Error(refusal);
  }
}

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
// namespace, so every lease has its devices first. With them off, the host taps wait for the
// reconcile, which marks the imps whose VMs are gone stopped before it recreates a tap.
export async function restoreNetworkEarly(context: ImpHost & ImpVms): Promise<void> {
  await requireNetnsLeasesRunnable(context);

  if (context.config.guestNetns === null) {
    return;
  }

  await resumeSlotLeases(context);

  await context.guestNetwork.ensureSlots();
}

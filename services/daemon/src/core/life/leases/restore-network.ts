import { getErrorMessage } from '@impz/shared';
import { pickNetnsRefusal } from '../../../host-net/leases/pick-netns-refusal';
import { listSlotLeases } from '../../../platform/db/list-slot-leases';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { collectWakeLeases } from './collect-wake-leases';
import type { OpenWake } from './collect-wake-leases';
import type { SlotLeases } from './create-slot-leases';
import { resumeSlotLeases } from './resume-slot-leases';

interface NetworkDependencies {
  readonly db: ImpDatabase;
  readonly config: { readonly guestNetns: object | null };
  readonly guestNetwork: Pick<
    SlotLeases,
    'ensureSlots' | 'listRetiringLeases' | 'releaseSlot' | 'setupSlot' | 'writeMissingLeases'
  >;
  readonly readOpenWakes: (db: ImpDatabase) => Promise<readonly OpenWake[]>;
}

// Runs before impd resumes any operation: with namespaces on, a recovered wake needs its guest's
// namespace, so every lease has its devices first. With them off, only the cut wakes' taps come
// back now; the others wait for the match, which stops the imps whose VMs are gone first.
export async function restoreNetwork(deps: NetworkDependencies): Promise<void> {
  await requireNetnsLeasesRunnable(deps);

  if (deps.config.guestNetns === null) {
    await restoreWakeTaps(deps);

    return;
  }

  await resumeSlotLeases(deps.guestNetwork);

  await deps.guestNetwork.ensureSlots();
}

// Fails when a lease holds a namespace that this impd, with namespaces off, cannot run.
async function requireNetnsLeasesRunnable(deps: NetworkDependencies): Promise<void> {
  const held = await listSlotLeases(deps.db);

  const refusal = pickNetnsRefusal(deps.config.guestNetns !== null, held);

  if (refusal !== null) {
    throw new Error(refusal);
  }
}

// With namespaces off, a container restart took the host tap that a cut wake's snapshot names, and
// the wake's load needs it before the match, which only restores the taps of running imps.
async function restoreWakeTaps(deps: NetworkDependencies): Promise<void> {
  const wakes = await deps.readOpenWakes(deps.db);
  const leases = await listSlotLeases(deps.db);

  for (const lease of collectWakeLeases(wakes, leases)) {
    // a tap that cannot be made fails only that wake, at its load; the other operations still resume
    try {
      await deps.guestNetwork.setupSlot({
        slot: lease.slot,
        impId: lease.impId,
        link: lease.link,
        state: 'open',
      });
    } catch (error) {
      getImpdLogger('imps').warning(
        'the tap of slot {slot} could not be made for its cut wake: {error}',
        { slot: String(lease.slot), error: getErrorMessage(error) },
      );
    }
  }
}

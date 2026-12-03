import { pickNetnsRefusal } from '../../host-net/leases/pick-netns-refusal';
import { releaseRetiringLeases } from '../../host-net/leases/release-retiring-leases';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpHost, ImpVms } from './imp-context';

// Runs before impd resumes any operation or accepts work: every imp holds a lease, each release
// that a restart cut resumes, and every lease has the devices that its guest needs.
export async function resumeSlotLeases(context: ImpHost & ImpVms): Promise<void> {
  const logger = getImpdLogger('imps');

  const held = await listSlotLeases(context.db);

  const refusal = pickNetnsRefusal(context.config.guestNetns !== null, held);

  if (refusal !== null) {
    throw new Error(refusal);
  }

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

  // a container restart took the devices of the imps that run, and every namespace
  await context.guestNetwork.ensureSlots();
}

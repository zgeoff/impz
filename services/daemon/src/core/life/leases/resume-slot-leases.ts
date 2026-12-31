import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { SlotLeases } from './create-slot-leases';
import { releaseRetiringLeases } from './release-retiring-leases';

// Gives every imp its lease, and resumes each release that a restart cut.
export async function resumeSlotLeases(
  network: Pick<SlotLeases, 'listRetiringLeases' | 'releaseSlot' | 'writeMissingLeases'>,
): Promise<void> {
  const logger = getImpdLogger('imps');

  const written = await network.writeMissingLeases();

  if (written > 0) {
    logger.info('wrote {written} slot lease(s) for imps from before leases', {
      written: String(written),
    });
  }

  const resumed = await releaseRetiringLeases(network);

  for (const failure of resumed.failures) {
    logger.warning('a slot release is still unfinished, and its slot stays taken: {failure}', {
      failure,
    });
  }
}

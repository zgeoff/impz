import { releaseRetiringLeases } from '../../host-net/leases/release-retiring-leases';
import { writeMissingLeases } from '../../host-net/leases/write-missing-leases';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpHost, ImpVms } from './imp-context';

// Runs before impd accepts work: every imp holds a lease, and each release that a restart cut
// resumes.
export async function resumeSlotLeases(context: ImpHost & ImpVms): Promise<void> {
  const logger = getImpdLogger('imps');

  const written = await writeMissingLeases({
    db: context.db,
    findAddress: context.findAddress,
    mintLeaseId: () => Bun.randomUUIDv7(),
  });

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

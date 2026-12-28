import { getErrorMessage } from '@impz/shared';
import { toSettledResult, toTagged } from '@zgeoff/std';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { DiskOperations } from '../../drivers/disk/types';
import type { ObservedImpFact } from '../../state/types';
import { commitImpFact } from '../../state/write-imp-fact';
import type { ImpID } from '../../tables/types';
import type { HeldRecord } from '../../turns/types';

export const MISSING_DISK = 'The disk is missing.';
export const EMPTY_DISK = 'The disk is empty.';

interface Measurement {
  readonly db: ImpDatabase;
  readonly disk: Pick<DiskOperations, 'readDiskBytes'>;
}

interface DiskOwner {
  readonly holdSurvivor: (imp: HeldRecord) => void;
  readonly updateState: (imp: HeldRecord, fact: ObservedImpFact) => Promise<HeldRecord>;
}

export async function measureImpDisk(context: Measurement, imp: HeldRecord, ops: DiskOwner) {
  const size = await toSettledResult(
    Promise.try(() => context.disk.readDiskBytes(toTagged<ImpID>(imp.id))),
  );

  const logger = getImpdLogger('imps').with({ imp: imp.name });

  if (size.status === 'rejected') {
    logger.warning('cannot measure the disk: {error}', { error: getErrorMessage(size.reason) });

    return;
  }

  const diskBytes = size.value;

  if (diskBytes === null || diskBytes === 0) {
    const error = diskBytes === null ? MISSING_DISK : EMPTY_DISK;

    if (imp.state === 'error' && imp.error === error) {
      return;
    }

    if (imp.vmId !== null) {
      ops.holdSurvivor(imp);
    }

    await ops.updateState(imp, { kind: 'failed', error, survivor: imp.vmId });

    return;
  }

  if (diskBytes !== imp.diskBytes) {
    await commitImpFact(context.db, imp, { kind: 'disk-measured', diskBytes });

    logger.info('disk measures {actual} bytes, previously recorded as {recorded}', {
      actual: String(diskBytes),
      recorded: String(imp.diskBytes),
    });
  }
}

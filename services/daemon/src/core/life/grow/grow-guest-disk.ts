import invariant from 'tiny-invariant';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { VmDriver } from '../../drivers/vm/types';
import { commitImpFact } from '../../state/write-imp-fact';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import { fitGuestDisk } from './fit-guest-disk';

interface GuestGrowth {
  readonly db: ImpDatabase;
  readonly vms: Pick<VmDriver, 'growDisk'>;
}

// fits a guest that woke on a disk that grew while it slept
export async function growGuestDisk(deps: GuestGrowth, imp: HeldRecord): Promise<HeldRecord> {
  await fitGuestDisk(deps.vms, imp);

  const updated = await commitImpFact(deps.db, imp, { kind: 'disk-fitted', vmID: imp.vmId });

  invariant(updated);

  return toHeldRecord(imp, updated);
}

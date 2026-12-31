import { commitImpFact } from '../../state/write-imp-fact';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import type { MatchDependencies } from './types';

// Dates the disk of an imp whose row names no VM, because the VM found beside it may have written
// to that disk. This comes before the stop: a restart after the stop finds no VM to date it for.
export async function stampDisk(
  deps: Pick<MatchDependencies, 'db'>,
  imp: HeldRecord,
): Promise<HeldRecord> {
  const stamped = await commitImpFact(deps.db, imp, { kind: 'disk-written' });

  return stamped === null ? imp : toHeldRecord(imp, stamped);
}

import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { buildSleepTag } from '../../../vm/sleep/build-sleep-tag';
import { removeHold } from '../../../vm/storage/artifacts/remove-hold';
import { writeImpFact } from '../../state/write-imp-fact';

interface SpentMemory {
  readonly impID: string;
  readonly artifactID: string;

  // impd's clock
  readonly at: number;
}

// A guest may run from here on and write the disk, so the memory that it resumes from loses its
// `sleep` tag, and the imp's row says that its next boot is a cold one. The wake's hold keeps the
// files as the guest's base until the next sleep commits.
export async function writeMemorySpent(
  trx: ImpTransaction,
  spent: Readonly<SpentMemory>,
): Promise<void> {
  await removeHold(trx, spent.artifactID, { tag: buildSleepTag(spent.impID) });

  const changed = await writeImpFact(trx, {
    id: spent.impID,
    at: spent.at,
    fact: { kind: 'memory-spent' },
  });

  if (changed === null) {
    throw new Error(`imp ${spent.impID} changed while its wake ran`);
  }
}

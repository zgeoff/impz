import invariant from 'tiny-invariant';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeImpFact } from '../state/write-imp-fact';
import type { HeldRecord } from '../turns/types';
import type { CreateDiskSizing } from './types';

interface NewDiskSize {
  readonly diskBytes: number | undefined;
  readonly isGrowPending: boolean;
}

// Grows a new imp's disk from its image's size to its own, and stores the size it ended with
export async function growNewDisk(
  sizing: Readonly<CreateDiskSizing>,
  imp: HeldRecord,
  size: NewDiskSize,
): Promise<void> {
  const cloneBytes = sizing.readCloneBytes(imp.id);

  const sizedBytes = await sizing.growDiskFile(imp.id, size.diskBytes ?? 0);

  if (sizedBytes > cloneBytes) {
    await sizing.fitFilesystem(imp);
  }

  await withImpTransaction(sizing.db, async (trx, at) => {
    const written = await writeImpFact(trx, {
      id: imp.id,
      at,
      fact: {
        kind: 'disk-made',
        diskBytes: sizedBytes,
        isGrowPending: size.isGrowPending,
        expected: { state: 'creating', vmId: null },
      },
    });

    invariant(written, `imp ${imp.id} changed while its new disk was sized`);
  });
}

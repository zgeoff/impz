import invariant from 'tiny-invariant';
import { readImpDiskStatus } from '../../platform/db/read-imp-disk-status';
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
    // Boot setup runs in the same imp turn and can record a failed boot with its VM first.
    const current = await readImpDiskStatus(trx, imp.id);

    invariant(current?.state === 'creating' || current?.state === 'error');

    const written = await writeImpFact(trx, {
      id: imp.id,
      at,
      fact: {
        kind: 'disk-written',
        expected: current,
        disk: { bytes: sizedBytes, pending: size.isGrowPending, expected: current },
      },
    });

    invariant(written, `imp ${imp.id} changed while its new disk was sized`);
  });
}

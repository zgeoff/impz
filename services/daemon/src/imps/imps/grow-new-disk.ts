import invariant from 'tiny-invariant';
import { writeImpFact } from '../../core/state/write-imp-fact';
import type { HeldRecord } from '../../core/turns/types';
import { readImpDiskStatus } from '../../platform/db/read-imp-disk-status';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { growDiskFile, readFileBytes } from './grow-disk-file';
import { growStoppedFilesystem } from './grow-stopped-filesystem';
import type { ImpHost, ImpVms } from './imp-context';

interface NewDiskSize {
  readonly diskBytes: number | undefined;
  readonly isGrowPending: boolean;
}

// Grows a new imp's disk from its image's size to its own, and stores the size it ended with
export async function growNewDisk(
  context: ImpHost & ImpVms,
  imp: HeldRecord,
  size: NewDiskSize,
): Promise<void> {
  const paths = context.findPaths(imp.id);
  const cloneBytes = readFileBytes(paths.disk);

  const sizedBytes = await growDiskFile(context.disk, imp.id, size.diskBytes ?? 0);

  if (sizedBytes > cloneBytes) {
    await growStoppedFilesystem(context, imp.name, paths.disk);
  }

  await withImpTransaction(context.db, async (trx, at) => {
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

import { appendImpChange } from './append-imp-change';
import type { ImpRecord } from './list-imps';
import { toImpRecord } from './to-imp-record';
import type { ImpTransaction } from './with-imp-transaction';

interface ImpDiskWrite {
  readonly id: string;

  // impd's clock as the transaction starts, the time of its event
  readonly at: number;
  readonly diskBytes: number;
  readonly isGrowPending: boolean;
}

// The size inside a transaction that the caller commits, as a durable step's write does
export async function writeImpDisk(
  trx: ImpTransaction,
  disk: Readonly<ImpDiskWrite>,
): Promise<ImpRecord> {
  const before = await trx
    .selectFrom('imps')
    .select('disk_bytes')
    .where('id', '=', disk.id)
    .executeTakeFirst();

  const row = await trx
    .updateTable('imps')
    .set({ disk_bytes: disk.diskBytes, disk_grow_pending: disk.isGrowPending ? 1 : 0 })
    .where('id', '=', disk.id)
    .returningAll()
    .executeTakeFirstOrThrow();

  const sized = toImpRecord(row);

  if (before?.disk_bytes === sized.diskBytes) {
    return sized;
  }

  return appendImpChange(trx, disk.at, sized, { reason: 'resized' });
}

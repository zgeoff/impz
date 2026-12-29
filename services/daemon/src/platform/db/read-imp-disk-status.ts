import type { ImpQueries } from './open-database';

// The fact writer compares the stored stamp even while a VM makes it unavailable to readers.
export async function readImpDiskStatus(db: ImpQueries, id: string) {
  const row = await db
    .selectFrom('imps')
    .select(['state', 'vm_id', 'disk_bytes', 'disk_grow_pending', 'disk_changed_at_ms'])
    .where('id', '=', id)
    .executeTakeFirst();

  return (
    row && {
      id,
      state: row.state,
      vmId: row.vm_id,
      diskBytes: row.disk_bytes,
      isDiskGrowPending: row.disk_grow_pending === 1,
      storedDiskChangedAtMs: row.disk_changed_at_ms,
    }
  );
}

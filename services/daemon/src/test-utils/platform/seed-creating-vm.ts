import type { ImpDatabase } from '../../platform/db/open-database';

// Older creates recorded the VM ID on a creating row. A current boot first names it when running.
export async function seedCreatingVM(db: ImpDatabase, id: string, vmID: string): Promise<void> {
  await db
    .updateTable('imps')
    .set({ vm_id: vmID })
    .where('id', '=', id)
    .where('state', '=', 'creating')
    .returning('id')
    .executeTakeFirstOrThrow();
}

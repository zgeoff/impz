import type { ImpDatabase } from '../../platform/db/open-database';

export async function seedCreatingVM(db: ImpDatabase, id: string, vmID: string): Promise<void> {
  await db
    .updateTable('imps')
    .set({ vm_id: vmID })
    .where('id', '=', id)
    .where('state', '=', 'creating')
    .executeTakeFirstOrThrow();
}

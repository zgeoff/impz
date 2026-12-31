import type { ImpDatabase } from '../../../platform/db/open-database';

// Writes another approver into a grant's row, as a repair of the database by hand can.
export async function seedGrantApprover(
  db: ImpDatabase,
  grantID: string,
  approvedBy: string,
): Promise<void> {
  await db.updateTable('user').set({ approvedBy }).where('id', '=', grantID).execute();
}

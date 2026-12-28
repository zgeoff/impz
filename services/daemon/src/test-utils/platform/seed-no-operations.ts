import type { ImpDatabase } from '../../platform/db/open-database';

// Leaves no durable operation behind, as the state of an impd that ran before operations did
export async function seedNoOperations(db: ImpDatabase): Promise<void> {
  await db.deleteFrom('operations').execute();
}

// Older versions could prune a completed child whose parent still needed the outcome.
export async function seedPrunedOperation(db: ImpDatabase, id: string): Promise<void> {
  await db.deleteFrom('operations').where('id', '=', id).execute();
}

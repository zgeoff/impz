import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { createTestCheckpointPins } from './create-test-checkpoint-pins';

// Pins a checkpoint for a caller, on a database that no impd runs on yet.
export async function seedCheckpointPin(
  db: LoggedDatabase,
  checkpoint: Readonly<{ id: string; impId: string }>,
  caller: string,
): Promise<void> {
  const pins = await createTestCheckpointPins(db);

  await pins.transact((trx) => pins.writePin(trx, caller, checkpoint));
}

import { readOpenOperations } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import { MOVE_START_KIND } from './move-start-kind';

// Refuses a start of an imp that another start has under way, so the earlier start keeps the imp.
export async function requireNoOtherStart(
  db: ImpDatabase,
  imp: Readonly<{ id: string }>,
  request: Readonly<{ name: string; operationId: string }>,
): Promise<void> {
  const starts = await readOpenOperations(db, { kind: MOVE_START_KIND });

  const isStarting = starts.some(
    (start) => start.targetId === imp.id && start.id !== request.operationId,
  );

  if (isStarting) {
    throw new ImpdError('CONFLICT', { message: `${request.name} has a move already` });
  }
}

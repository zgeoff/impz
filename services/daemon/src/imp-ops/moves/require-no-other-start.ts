import { formatImpRef } from '@impz/api';
import { readOpenOperations } from '@impz/durable';
import { MOVE_START_KIND } from '../../features/moves/move-start-kind';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';

// Refuses a start of an imp that another start has under way, so the earlier start keeps the imp.
export async function requireNoOtherStart(
  db: ImpDatabase,
  imp: Readonly<{ id: string; name: string; project: string | null }>,
  operationId: string,
): Promise<void> {
  const starts = await readOpenOperations(db, { kind: MOVE_START_KIND });

  const isStarting = starts.some((start) => start.targetId === imp.id && start.id !== operationId);

  if (isStarting) {
    throw new ImpdError('CONFLICT', { message: `${formatImpRef(imp)} has a move already` });
  }
}

import { formatImpRef } from '@impz/api';
import { readOpenOperations } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import { MOVE_START_KIND } from './move-start-kind';

// Refuses the abort of an imp that a start holds before its mark, while it writes the checkpoints'
// history: the start would mark the imp after the abort returned, and move it.
export async function requireNoUnmarkedStart(
  db: ImpDatabase,
  imp: Readonly<{ id: string; name: string; project: string | null }>,
): Promise<void> {
  const starts = await readOpenOperations(db, { kind: MOVE_START_KIND });

  if (starts.some((start) => start.targetId === imp.id)) {
    throw new ImpdError('CONFLICT', {
      message: `${formatImpRef(imp)} is still starting its move: abort it again in a moment`,
    });
  }
}

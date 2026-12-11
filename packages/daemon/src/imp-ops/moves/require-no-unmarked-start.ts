import { formatImpRef } from '@impz/api';
import { readOpenOperations } from '@impz/durable';
import type { Operation } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import { MOVE_START_KIND } from './move-start-kind';

// Refuses the abort of an imp that a start holds before its mark: the start would mark the imp
// after the abort returned. The caller reads the starts before the imp, so a start that marks the
// imp and ends between the two reads is still seen.
export async function requireNoUnmarkedStart(
  db: ImpDatabase,
  imp: Readonly<{ id: string; name: string; project: string | null }>,
  startsBefore: readonly Operation[],
): Promise<void> {
  const starts = [...startsBefore, ...(await readOpenOperations(db, { kind: MOVE_START_KIND }))];

  if (starts.some((start) => start.targetId === imp.id)) {
    throw new ImpdError('CONFLICT', {
      message: `${formatImpRef(imp)} is still starting its move: abort it again in a moment`,
    });
  }
}

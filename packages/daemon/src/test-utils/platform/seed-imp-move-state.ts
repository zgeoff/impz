import type { MoveState } from '@impz/api';
import type { SeedDeps } from './types';

// A move mark that the transitions refuse: the move's own writes only go forward, and a crash
// between two writes leaves the mark behind the stored receipt.
export async function seedImpMoveState(
  deps: SeedDeps,
  impId: string,
  moveState: MoveState,
): Promise<void> {
  await deps.db
    .updateTable('imps')
    .set({ move_state: moveState })
    .where('id', '=', impId)
    .execute();
}

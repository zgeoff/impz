import type { ImpClient } from '../config/create-imp-client';

// Reads the open move of an imp that a user typed as an ID, a name or `project/name`. A host shows
// no imp that it sent off or still brings over, and its open moves name one all the same.
export async function readOpenMove(client: Pick<ImpClient, 'moves'>, ref: string) {
  const moves = await client.moves.list();

  const open = moves.find((move) => {
    const imp = move.imp;
    const name = imp.project === null ? imp.name : `${imp.project}/${imp.name}`;

    return imp.id === ref || name === ref;
  });

  return open ?? null;
}

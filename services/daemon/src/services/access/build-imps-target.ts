import type { ImpAttributes } from '@impz/api';
import type { Target } from '../../platform/caller/types';

export function buildImpsTarget(
  imps: readonly ImpAttributes[],
  forksOrMoves: boolean,
  becomes: Readonly<ImpAttributes> | null,
): Target {
  return forksOrMoves
    ? { on: 'imps', imps, becomes, forksOrMoves: true }
    : { on: 'imps', imps, becomes };
}

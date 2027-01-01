import type { Imp } from '../../core/write-imp/imp';

// What a claim of a move answers: the imp is on its way out, went to another host, or is not here yet
const MOVE_CODES: ReadonlySet<string> = new Set(['MOVING', 'MOVED', 'ARRIVING']);

export function isMoveClaim(claim: Imp['claim'] | undefined): boolean {
  return claim !== null && claim !== undefined && MOVE_CODES.has(claim.refusal.code);
}

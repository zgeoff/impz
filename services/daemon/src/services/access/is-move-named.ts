import type { Scope } from '@impz/api';
import { toMoveClaim } from '../../platform/db/to-move-claim';

// A caller who may use or change an imp hears that a move took it away or hasn't brought it yet.
// To a read, and under any other claim that hides an imp, it is missing.
export function isMoveNamed(claim: object | null | undefined, scope: Scope): boolean {
  return scope !== 'read' && toMoveClaim(claim) !== null;
}

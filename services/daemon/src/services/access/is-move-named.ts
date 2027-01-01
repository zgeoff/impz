import type { Scope } from '@impz/api';
import type { Imp } from '../../core/write-imp/imp';
import { isMoveClaim } from './is-move-claim';

// A caller who may use or change an imp hears that a move took it away or hasn't brought it yet.
// To a read, and under any other claim that hides an imp, it is missing.
export function isMoveNamed(claim: Imp['claim'] | undefined, scope: Scope): boolean {
  return scope !== 'read' && isMoveClaim(claim);
}

import type { Scope } from '@impz/api';
import type { Refused } from '../../core/tables/refused';
import type { Imp } from '../../core/write-imp/imp';
import { buildNotFoundRefusal } from './build-not-found-refusal';
import { isMoveNamed } from './is-move-named';

interface HiddenCall {
  readonly scope: Scope;

  // the imp as the caller named it
  readonly reference: string;

  // null when the caller may make this call
  readonly refused: Refused | null;
}

// What a call answers for an imp that its claim hides.
export function pickHiddenRefusal(claim: NonNullable<Imp['claim']>, call: HiddenCall): Refused {
  if (call.refused?.code === 'UNAUTHORIZED') {
    return call.refused;
  }

  return call.refused === null && isMoveNamed(claim, call.scope)
    ? claim.refusal
    : buildNotFoundRefusal('imp', call.reference);
}

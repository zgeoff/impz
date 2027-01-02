import type { LiveCredential } from '../../api/types';
import { readAddressHolder } from '../../core/errors/build-address-taken-refusal';
import type { Refused } from '../../core/tables/refused';
import { isImpVisible } from './principal/is-imp-visible';

// The refusal in the words that this caller may read: it names the imp that has an address only to
// a caller who may see that imp.
export function showRefusal(refused: Refused, viewer: Readonly<LiveCredential>): Refused {
  const taken = readAddressHolder(refused);

  if (taken === undefined || taken.holder === null) {
    return refused;
  }

  return isImpVisible(viewer.principal, taken.holder, 'read', viewer.nowMs)
    ? { ...refused, message: taken.fullMessage }
    : refused;
}

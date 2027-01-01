import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';

// A peer's answer about a ticket. `CONFLICT` is its word that the ticket's phase allows no such
// call, which no wait changes. Every other refusal throws, so the caller asks again: the peer may
// have lost its clock, its trust or its database, and still have the imp.
export function requirePeerAnswer<T>(answer: T | Refused): T | Refused {
  if (isRefused(answer) && answer.code !== 'CONFLICT') {
    throw new Error(`the other host refused: ${answer.message}`);
  }

  return answer;
}

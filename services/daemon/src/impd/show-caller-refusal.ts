import type { Caller } from '../api/types';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { showRefusal } from '../services/access/show-refusal';

// The answer of an open in a guest, whose refusal goes to this caller by a way of its own, such as a
// WebSocket. impd's own work has no caller, and gets the refusal as it is.
export function showCallerRefusal<T>(
  answer: T | Refused,
  caller: Caller | null,
  nowMs: number,
): T | Refused {
  return isRefused(answer) && caller !== null
    ? showRefusal(answer, { principal: caller.principal, nowMs })
    : answer;
}

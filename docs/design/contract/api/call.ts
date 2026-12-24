import type { Check, HostCheck } from '../core/ask';
import type { Begun } from '../core/core';
import type { Refused } from '../core/refused';
import type { ImpID, Json, Stop } from '../core/types';
import type { Caller } from '../services/access';
import type { GrantCheck } from '../services/secrets-and-grants';
import type { Changed } from './changed';

// what the API server hands to each procedure
interface AnyCall {
  // for whoever filters a list, or checks a second imp
  readonly caller: Caller;

  // the caller as a lease and a retry key name it
  readonly holder: string;

  // aborted when the caller leaves, and only for a call that ends then
  readonly signal: Stop;

  // Answers a change. Waits for the end for as long as the input's "waitSeconds" says.
  readonly answer: <T>(
    begun: Begun<T> | Refused,
    show: (value: T) => Promise<Json>,
  ) => Promise<Changed<Json> | Refused>;
}

// a call whose "access" names an imp
export interface Call extends AnyCall {
  // found once from the input, so a name that changes hands in between changes nothing
  readonly impID: ImpID;

  // the caller's rights, checked after each wait and inside the write
  readonly by: Check;
}

// a call whose "access" names a grant
export interface GrantCall extends Call {
  readonly byGrant: GrantCheck;
}

// a call that names no imp
export interface HostCall extends AnyCall {
  readonly by: HostCheck;
}

import type { Check, HostCheck } from '../core/ask';
import type { Begun } from '../core/core';
import type { Refused } from '../core/refused';
import type { ImpID, Stop, Wire } from '../core/types';
import type { RequestFacts } from '../services/access';
import type { GrantCheck } from '../services/secrets-and-grants';
import type { Caller, ImageCheck } from '../services/types';
import type { Changed } from './changed';

// what the API server hands to a procedure whose access is "none", such as a login
export interface OpenCall {
  readonly from: RequestFacts;
  readonly signal: Stop;
  readonly setCookie: (cookie: string) => void;
}

// what it hands to every other procedure
interface AnyCall {
  // for whoever filters a list, or checks a second imp
  readonly caller: Caller;

  // the caller as a lease and a retry key name it
  readonly holder: string;

  // aborted when the caller leaves, and only for a call that ends then
  readonly signal: Stop;

  // the whole imp for this caller, as "imps.get" gives it, for an answer that has an imp
  readonly showImp: (id: ImpID) => Promise<Readonly<Record<string, Wire>>>;

  // Answers a change. Waits for the end for as long as the input's "waitSeconds" says.
  readonly answer: <T>(
    begun: Begun<T> | Refused,
    show: (value: T) => Promise<Wire>,
  ) => Promise<Changed<Wire> | Refused>;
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

// a call whose "access" names an image
export interface ImageCall extends AnyCall {
  readonly by: ImageCheck;
}

// a call that names no imp
export interface HostCall extends AnyCall {
  readonly by: HostCheck;
}

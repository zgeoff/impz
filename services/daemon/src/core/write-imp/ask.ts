import type { Refused } from '../tables/refused';
import type { ImpID, Stop, Trx } from '../tables/types';
import type { ClaimToken } from './claim';
import type { Imp, WritableImp } from './imp';

// Which imp, on whose word. Nobody can leave out "by": impd's own work says so.
export interface Ask {
  readonly id: ImpID;
  readonly by: Check | 'impd';
  readonly token?: ClaimToken;

  // ends the wait for a turn, and nothing after it
  readonly signal?: Stop;
}

// decides on the imp as it is now, inside the write
export type Check = (trx: Trx, imp: Imp) => Promise<Refused | null>;

// the same for a call that names no imp
export type HostCheck = (trx: Trx) => Promise<Refused | null>;

// more rows for the transaction that creates an imp; a refusal means that there is no imp
export type Also = (trx: Trx, imp: WritableImp) => Promise<Refused | null>;

// Log a failed optional callback. A required stop write that throws rolls back the step
// and keeps the work open until it commits or parks.
export type Rows = (trx: Trx, imp: WritableImp) => Promise<void>;

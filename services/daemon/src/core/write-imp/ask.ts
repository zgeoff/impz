import type { PrincipalId } from '@impz/api';
import type { ImpTransaction } from '../../platform/db/open-database';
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

// Runs a check on the imp as it is now, and throws its refusal. It runs in the transaction given,
// or in one of its own. The reference names the imp in an error.
export type RequireCheck = (
  id: ImpID,
  by: Check,
  reference: string,
  within?: ImpTransaction,
) => Promise<void>;

// The imp that a call acts on. Only its ID finds it, so a name that is used again never leads to
// another imp. The check runs after each wait: once the call has the imp's turn, and again once a
// guest that it opens has started. A start that fails ends the call with its own error.
export interface CallAsk extends Pick<Ask, 'by'> {
  readonly id: string;

  // What the caller called the imp, for an error to say. Left out, an error says the name that the
  // call last read, or the ID when the call never found the imp.
  readonly reference?: string;

  // the caller that stored work names; needed only by a call that stores work
  readonly callerID?: PrincipalId;
}

// On whose word stored work starts. Call the check in the transaction that stores the work, so that
// no change of the imp or of the caller's rights lands between the two. It throws a refusal.
export interface WorkCaller {
  readonly id: PrincipalId;
  readonly requireAllowed: (trx: ImpTransaction) => Promise<void>;
}

// the same for a call that names no imp
export type HostCheck = (trx: Trx) => Promise<Refused | null>;

// more rows for the transaction that creates an imp; a refusal means that there is no imp
export type Also = (trx: Trx, imp: WritableImp) => Promise<Refused | null>;

// Log a failed optional callback. A required stop write that throws rolls back the step
// and keeps the work open until it commits or parks.
export type Rows = (trx: Trx, imp: WritableImp) => Promise<void>;

import { toSettledResult } from '@zgeoff/std';
import type { LiveCredential, PartAccess, Principal } from '../../api/types';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { Trx } from '../../core/tables/types';
import { ImpdError } from '../../platform/errors/impd-error';

export interface CredentialReads {
  readonly readCredential: PartAccess['readCredential'];
  readonly now: () => number;
}

// a credential that has ended reads as its refusal, and any other failure throws
export async function readLiveCredential(
  reads: CredentialReads,
  principal: Readonly<Principal>,
  trx: Trx,
): Promise<LiveCredential | Refused> {
  const live = await toSettledResult(reads.readCredential(trx, principal, reads.now()));

  if (live.status === 'fulfilled') {
    return live.value;
  }

  const error: unknown = live.reason;

  if (error instanceof ImpdError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return buildRefused(String(error.code), error.message);
  }

  throw error;
}

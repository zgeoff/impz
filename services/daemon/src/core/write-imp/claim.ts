import type { ClaimToken } from '../../platform/db/types';
import type { Refused } from '../tables/refused';
import type { Imp } from './imp';

// Whose claim it is. Only Claims.buildToken makes one, so nobody claims an imp without saying how a
// restart settles it.
export type { ClaimToken } from '../../platform/db/types';

// a stored mark that keeps everyone without the token off an imp, for as long as it takes
export interface Claim {
  readonly token: ClaimToken;

  // what everyone else is told
  readonly refusal: Refused;

  // run: the owner may do anything with it. keep: it may copy the imp, change it, stop it and end the claim,
  // and nobody may start it. remove: all that is left is to remove it, and nothing ends this claim.
  // "remove" is refused while the imp has a VM.
  readonly ownerMay: 'run' | 'keep' | 'remove';

  // other features leave it out: it is not, or not yet, one of this host's imps
  readonly isHidden: boolean;
}

// What the owner of a token hears when it no longer fits: the imp is gone, nobody claims it, or
// another claim is there. Anyone without a token gets the claim's own refusal.
export type ClaimAnswer = 'NOT_FOUND' | 'CLAIM_ENDED' | 'CLAIM_CHANGED';

export interface Claims {
  readonly buildToken: (key: string) => ClaimToken;

  // null when the claim is another feature's, or there is none
  readonly readKey: (imp: Imp) => string | null;
}

export interface ClaimsSpec {
  readonly feature: string;

  // Gets each claim of this feature at every start, once the imp matches its VM and no stored work
  // on it is open. It keeps the claim, ends it or removes the imp.
  readonly recover: (imp: Imp, key: string) => Promise<void>;
}

export type OpenClaims = (spec: ClaimsSpec) => Claims;

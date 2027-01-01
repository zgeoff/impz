import { hasScope } from '@impz/api';
import type { GrantCheck, StoredGrant } from '@zgeoff/mcp-auth';
import type { Reach } from '../types';
import type { ImpLimits } from './imp-limits-schema';
import {
  formatScopeList,
  isPatternsWithin,
  pickGrantScope,
  pickLowerScope,
} from './pick-grant-scope';

export type HeldGrant = Pick<StoredGrant<ImpLimits>, 'scopes' | 'limits'> & {
  readonly approvedBy: string;
};

// A grant an imp token approved, before impd moved its grants to the shared OAuth server, lasts
// only while that token still covers its scope and imps, and acts with no more than the token's
// scope. The owner's passkey approves every later grant. covers: what that token reaches now.
export function pickGrantCheck(grant: HeldGrant, covers: Readonly<Reach> | null): GrantCheck {
  if (grant.approvedBy === 'passkey') {
    return { kind: 'allow', scopes: grant.scopes };
  }

  const scope = pickGrantScope(grant.scopes);
  const imps = grant.limits?.imps ?? null;

  if (covers === null || !hasScope(covers.scope, scope)) {
    return { kind: 'revoke', reason: 'the token that approved it no longer covers it' };
  }

  if (!isPatternsWithin(imps, covers.imps)) {
    return { kind: 'revoke', reason: 'the token that approved it no longer covers it' };
  }

  return {
    kind: 'allow',
    scopes: formatScopeList(pickLowerScope(scope, covers.scope)).split(' '),
  };
}

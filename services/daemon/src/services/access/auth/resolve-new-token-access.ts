import type { AccessGrant, Scope } from '@impz/api';
import invariant from 'tiny-invariant';
import type { Principal } from '../../../api/types';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import { pickUncoveredGrant } from '../principal/pick-uncovered-grant';
import { toLegacyGrants } from '../principal/to-legacy-grants';
import { toLegacyReach } from '../principal/to-legacy-reach';

// Grants, or the scope and imp patterns of a token from before grants, and not both
export interface TokenAccessInput {
  readonly grants?: readonly AccessGrant[];
  readonly scope?: Scope;
  readonly imps?: readonly string[] | null;
}

interface ResolvedAccess {
  readonly grants: readonly AccessGrant[];

  // what the token row stores in grants: null for a token from before grants
  readonly stored: readonly AccessGrant[] | null;
  readonly scope: Scope;
  readonly imps: readonly string[] | null;
}

// The grants a new token holds, from its grants or from its scope and imps, with the scope and
// imps that summarise them. Refuses a self grant, and a grant that none of the caller's grants
// covers.
export function resolveNewTokenAccess(
  token: Readonly<TokenAccessInput>,
  caller: Readonly<Pick<Principal, 'grants'>>,
): ResolvedAccess | Refused {
  const access = resolveAccess(token);

  if (isRefused(access)) {
    return access;
  }

  const uncovered = pickUncoveredGrant(caller.grants, access.grants);

  return uncovered === null
    ? access
    : buildRefused(
        'FORBIDDEN',
        `a grant of scope ${uncovered.scope} that none of your grants covers`,
      );
}

function resolveAccess(token: Readonly<TokenAccessInput>): ResolvedAccess | Refused {
  if (token.grants !== undefined) {
    if (token.grants.some((grant) => grant.on === 'self')) {
      return buildRefused(
        'BAD_REQUEST',
        'a token may not hold a self grant, which only an imp holds',
      );
    }

    return {
      grants: token.grants,
      stored: token.grants,
      ...toLegacyReach({ grants: token.grants }),
    };
  }

  // the route's schema holds that a token has grants, or a scope
  invariant(token.scope !== undefined, 'a token has no grants and no scope');

  const imps = token.imps ?? null;

  return {
    grants: toLegacyGrants({ scope: token.scope, imps }),
    stored: null,
    scope: token.scope,
    imps,
  };
}

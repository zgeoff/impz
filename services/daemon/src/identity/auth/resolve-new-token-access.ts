import type { AccessGrant, Scope } from '@impz/api';
import invariant from 'tiny-invariant';
import { ImpdError } from '../../platform/errors/impd-error';
import { pickUncoveredGrant } from '../../platform/principal/pick-uncovered-grant';
import { toLegacyGrants } from '../../platform/principal/to-legacy-grants';
import { toLegacyReach } from '../../platform/principal/to-legacy-reach';
import type { Principal } from '../../platform/principal/types';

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
): ResolvedAccess {
  const access = resolveAccess(token);

  requireCoveredGrants(caller.grants, access.grants);

  return access;
}

// The write runs this again in its transaction with the caller's grants as its row holds them
// then.
export function requireCoveredGrants(
  own: readonly AccessGrant[],
  wanted: readonly AccessGrant[],
): void {
  const uncovered = pickUncoveredGrant(own, wanted);

  if (uncovered !== null) {
    throw new ImpdError('FORBIDDEN', {
      message: `a grant of scope ${uncovered.scope} that none of your grants covers`,
    });
  }
}

function resolveAccess(token: Readonly<TokenAccessInput>): ResolvedAccess {
  if (token.grants !== undefined) {
    if (token.grants.some((grant) => grant.on === 'self')) {
      throw new ImpdError('BAD_REQUEST', {
        message: 'a token may not hold a self grant, which only an imp holds',
      });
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

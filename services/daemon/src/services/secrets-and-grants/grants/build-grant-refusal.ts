import { match } from 'ts-pattern';
import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { ScopeRefusal } from './pick-scope-for-grant';

type GrantRefusal =
  | ScopeRefusal
  | { readonly kind: 'no-secret' }
  | { readonly kind: 'no-grant' }
  | { readonly kind: 'generation-changed' }
  | { readonly kind: 'clash'; readonly secretName: string; readonly host: string };

// Why an imp gets or keeps no grant of a secret, as the caller reads it
export function buildGrantRefusal(
  impName: string,
  secretName: string,
  refusal: Readonly<GrantRefusal>,
): Refused {
  const secret = { kind: 'secret', name: secretName };
  const grant = { kind: 'grant', name: `${impName}/${secretName}` };

  return match(refusal)
    .with({ kind: 'no-secret' }, () =>
      buildRefused('NOT_FOUND', `secret ${secretName} not found`, secret),
    )
    .with({ kind: 'no-grant' }, () =>
      buildRefused('NOT_FOUND', `grant ${grant.name} not found`, grant),
    )
    .with({ kind: 'generation-changed' }, () =>
      buildRefused(
        'CONFLICT',
        `secret ${secretName} was rebound or deleted since its generation was read`,
        secret,
      ),
    )
    .with({ kind: 'binding-changed' }, () =>
      buildRefused(
        'CONFLICT',
        `secret ${secretName} has another client ID or permission set than the one the grant was made under`,
        grant,
      ),
    )
    .with({ kind: 'scope-missing' }, () =>
      buildRefused(
        'BAD_REQUEST',
        `secret ${secretName} is a github-app secret, so its grant needs a scope: send scope, or pass --repos to impz grants add (--repos octo-org/widgets,octo-org/gadgets, or --repos octo-org:all)`,
      ),
    )
    .with({ kind: 'scope-kind' }, (refused) =>
      buildRefused(
        'BAD_REQUEST',
        `scope is for a ${refused.scopeKind} secret, but ${secretName} is a ${refused.secretKind} secret, which takes no scope; leave scope out`,
      ),
    )
    .with({ kind: 'clash' }, (refused) =>
      buildRefused(
        'CONFLICT',
        `secret ${refused.secretName} already gives ${impName} a credential for ${refused.host}`,
        grant,
      ),
    )
    .exhaustive();
}

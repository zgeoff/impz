import { match } from 'ts-pattern';
import { buildCredentialGoneError } from '../errors/build-credential-gone-error';
import {
  buildConflictError,
  buildForbiddenError,
  buildNotFoundError,
} from '../errors/build-not-found-error';
import { ImpdError } from '../errors/impd-error';
import type { GrantClash, GrantOutcome } from './create-checked-grant';

// Why a secret was not granted to an imp, as its caller reads it
export function buildAddGrantError(
  impName: string,
  secretName: string,
  outcome: Exclude<GrantOutcome, { readonly kind: 'granted' }>,
): ImpdError {
  return match(outcome)
    .with({ kind: 'no-secret' }, () => buildNotFoundError('secret', secretName))
    .with({ kind: 'no-token' }, () => buildCredentialGoneError())
    .with({ kind: 'generation-changed' }, () => buildGenerationChangedError(secretName))
    .with({ kind: 'not-grantable' }, () => buildNotGrantableError(secretName))
    .with({ kind: 'binding-changed' }, () => buildBindingChangedError(impName, secretName))
    .with({ kind: 'scope-missing' }, () => buildScopeMissingError(secretName))
    .with({ kind: 'scope-kind' }, (refused) =>
      buildScopeKindError(secretName, refused.secretKind, refused.scopeKind),
    )
    .with({ kind: 'clash' }, (refused) => buildClashError(impName, secretName, refused.clash))
    .exhaustive();
}

export function buildNotGrantableError(secretName: string) {
  return buildForbiddenError(
    `secret ${secretName} is not one this caller may grant`,
    'not_grantable',
  );
}

function buildGenerationChangedError(secretName: string) {
  return buildConflictError(
    'secret',
    secretName,
    `secret ${secretName} was rebound or deleted since its generation was read`,
  );
}

function buildBindingChangedError(impName: string, secretName: string) {
  return buildConflictError(
    'grant',
    `${impName}/${secretName}`,
    `secret ${secretName} has another client ID or permission set than the one the grant was made under`,
  );
}

function buildScopeMissingError(secretName: string) {
  return new ImpdError('BAD_REQUEST', {
    message: `secret ${secretName} is a github-app secret, so its grant needs a scope: send scope, or pass --repos to impz grants add (--repos octo-org/widgets,octo-org/gadgets, or --repos octo-org:all)`,
  });
}

function buildScopeKindError(secretName: string, secretKind: string, scopeKind: string) {
  return new ImpdError('BAD_REQUEST', {
    message: `scope is for a ${scopeKind} secret, but ${secretName} is a ${secretKind} secret, which takes no scope; leave scope out`,
  });
}

function buildClashError(impName: string, secretName: string, clash: Readonly<GrantClash>) {
  return buildConflictError(
    'grant',
    `${impName}/${secretName}`,
    `secret ${clash.secretName} already gives ${impName} a credential for ${clash.host}`,
  );
}

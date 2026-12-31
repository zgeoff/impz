import { ROOT_TOKEN_ID } from '../../../platform/caller/constants';
import type { Principal } from '../../../platform/caller/types';

type CredentialSubject = Pick<
  Principal,
  'kind' | 'display' | 'credentialId' | 'revokedBy' | 'expiresAt' | 'ownCredential'
>;

// The IDs the rows of each table still hold, among the IDs that could end a principal. `own` holds
// the ID of its own credential while the way in that made the principal says it is live.
export interface FoundCredentialRows {
  readonly tokens: ReadonlySet<string>;
  readonly sshKeys: ReadonlySet<string>;
  readonly users: ReadonlySet<string>;
  readonly own: ReadonlySet<string>;
}

export type CredentialVerdict =
  | { readonly kind: 'live' }
  | { readonly kind: 'removed' }
  | { readonly kind: 'expired' };

// Pure: a credential is live while every row that ends it when removed is still there, and its
// expiry has not passed. A principal with no such row, such as a tailnet caller, a service client
// or the root token, ends only by expiry.
export function pickCredentialVerdict(
  principal: Readonly<CredentialSubject>,
  found: Readonly<FoundCredentialRows>,
  nowMs: number,
): CredentialVerdict {
  const isGone = principal.revokedBy.some(
    (id) => id !== ROOT_TOKEN_ID && !isFound(principal, found, id),
  );

  if (isGone) {
    return { kind: 'removed' };
  }

  return principal.expiresAt !== null && nowMs >= principal.expiresAt
    ? { kind: 'expired' }
    : { kind: 'live' };
}

// An SSH key's own ID is a `token_ssh_keys` row and an OAuth grant's is a `user` row; any other ID
// is a token's, but for the one that the principal's way in answers for.
function isFound(
  principal: Readonly<CredentialSubject>,
  found: Readonly<FoundCredentialRows>,
  id: string,
): boolean {
  if (id === principal.ownCredential?.id) {
    return found.own.has(id);
  }

  if (principal.kind === 'ssh' && id === principal.credentialId) {
    return found.sshKeys.has(id);
  }

  if (principal.kind === 'oauth' && id === principal.credentialId) {
    return found.users.has(id);
  }

  return found.tokens.has(id);
}

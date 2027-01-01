import type { Completed } from '../types';

interface IdentityTokenDeps {
  readonly host: string;
  readonly mintIdentityToken?: ((audience: string) => string | null) | undefined;
}

// The audience is the rule's host as the guest names it, never the upstream.
export function findIdentityToken(deps: IdentityTokenDeps, credential: Completed): string | null {
  return credential.wantsIdentity ? (deps.mintIdentityToken?.(deps.host) ?? null) : null;
}

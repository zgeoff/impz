import type { Scope } from '@impz/api';
import type { Principal, RequestFacts } from '../../api/types';

// what one way to sign in says of a request: `absent` lets the next way try, and `refused` ends the
// search
export type AuthAnswer =
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'principal'; readonly principal: Principal };

export interface WayIn {
  readonly on: readonly RequestFacts['listener'][];
  readonly authenticate: (request: RequestFacts) => Promise<AuthAnswer>;
}

// the imp tokens, held in memory
export interface Tokens {
  readonly findById: (id: string) => Principal | null;
  readonly authenticate: (secret: string) => Principal | null;
}

export interface Revocations {
  readonly isRevoked: (id: string) => boolean;
  readonly revoke: (id: string) => void;
}

// a write's open transaction, in which a credential is read again
export type LiveQueries = Parameters<NonNullable<Principal['ownCredential']>['readLive']>[0];

// the highest scope that a caller holds, and the name patterns of its imps: null for every imp
export interface Reach {
  readonly scope: Scope;
  readonly imps: readonly string[] | null;
}

// A browser takes the secure name only over HTTPS.
export interface SessionCookieNames {
  readonly plain: string;
  readonly secure: string;
}

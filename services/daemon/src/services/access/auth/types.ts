import type { Principal } from '../../../platform/caller/types';
import type { TailnetIdentities } from './create-tailnet-identities';
import type { KnownHosts } from './is-allowed-ambient-request';
import type { TokenStore } from './token-store';

// `absent`: this way in was not tried, so the next one is. `refused`: it was tried and failed,
// which stops the chain. `principal`: it proved who is calling.
export type AuthAnswer =
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'principal'; readonly principal: Principal };

export interface Authenticator {
  readonly on: readonly ('api' | 'public')[];
  readonly authenticate: (request: Request) => Promise<AuthAnswer>;
}

export interface CallerSources {
  readonly tokens: Pick<TokenStore, 'authenticate' | 'findById'>;
  readonly rootToken: string;
  readonly now: () => number;

  readonly tailnet: {
    readonly identities: TailnetIdentities;
    readonly knownHosts: KnownHosts;
  } | null;
}

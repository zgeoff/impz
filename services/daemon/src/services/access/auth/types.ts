import type { Principal, RequestFacts } from '../../../api/types';
import type { TailnetIdentities } from './create-tailnet-identities';
import type { KnownHosts } from './is-allowed-ambient-request';
import type { TokenStore } from './token-store';

// `absent`: this way in was not tried, so the next one is. `refused`: it was tried and failed,
// which stops the chain. `principal`: it proved who is calling.
export type AuthAnswer =
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'principal'; readonly principal: Principal };

// One kind of credential. A feature adds the ones that it owns, such as the dashboard's session.
export interface WayIn {
  readonly on: readonly RequestFacts['listener'][];
  readonly authenticate: (request: RequestFacts) => Promise<AuthAnswer>;
}

export interface CallerSources {
  readonly tokens: Pick<TokenStore, 'authenticate'>;
  readonly waysIn: readonly WayIn[];
  readonly now: () => number;

  readonly tailnet: {
    readonly identities: TailnetIdentities;
    readonly knownHosts: KnownHosts;
  } | null;
}

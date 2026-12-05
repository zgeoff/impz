import type { Authenticated } from '../../platform/principal/authenticated';

// `absent`: this way in was not tried, so the next one is. `refused`: it was tried and failed,
// which stops the chain. `principal`: it proved who is calling.
export type AuthAnswer =
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly message: string }
  | ({ readonly kind: 'principal' } & Authenticated);

export interface Authenticator {
  readonly name: string;
  readonly authenticate: (request: Request) => Promise<AuthAnswer>;
}

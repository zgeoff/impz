import type { PeerRead } from '../../features/moves/trust/types';
import type { PeerCaller } from '../../imp-ops/moves/types';
import type { PeerClaim } from './parse-peer-claim';

export type SetRoute = { readonly kind: 'index' } | { readonly kind: 'blob'; readonly hex: string };

// A request that a trusted key signed, which nothing else has checked yet
export interface Verified {
  readonly request: Request;
  readonly caller: PeerCaller;
  readonly claim: PeerClaim;
  readonly trustEnd?: PeerRead | undefined;

  // the URL the request was signed for: this host's own peer URL, with the request's path and query
  readonly targetUri: string;

  // the name this host trusts the issuer under
  readonly name: string;
}

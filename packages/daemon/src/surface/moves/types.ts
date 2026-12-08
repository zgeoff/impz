import type { CheckedTicket } from '../../imp-ops/moves/require-move-ticket';
import type { PeerCaller } from '../../imp-ops/moves/types';
import type { PeerClaim } from './parse-peer-claim';

export type SetRoute = { readonly kind: 'index' } | { readonly kind: 'blob'; readonly hex: string };

// A request that a trusted key signed, which nothing else has checked yet
export interface Verified {
  readonly request: Request;
  readonly caller: PeerCaller;
  readonly claim: PeerClaim;

  // the URL the request was signed for: this host's own peer URL, with the request's path and query
  readonly targetUri: string;

  // the name this host trusts the issuer under
  readonly name: string;
}

export interface StepContext {
  readonly verified: Verified;
  readonly checked: CheckedTicket;
  readonly body: Uint8Array<ArrayBuffer> | null;
  readonly isBodyValid: boolean;
}

import type { Receipt } from './build-ticket-header';

export type ReceivedPart =
  | { readonly kind: 'part'; readonly part: number }
  | { readonly kind: 'receipt'; readonly receipt: Receipt };

// The host that signed a request, whose signature was checked against this key of the issuer
export interface PeerCaller {
  readonly issuer: string;
  readonly keyX: string;
}

export type PeerStep = 'offer' | 'first-part' | 'part' | 'finish' | 'commit' | 'abort';

// What a stream request carries: the part's number, its body when its digest matched, and whether
// the digest failed
export interface PartRequest {
  readonly part: number;
  readonly isFinish: boolean;
  readonly body: Uint8Array | null;
  readonly isBodyValid: boolean;
}

export type StreamOutcome = { readonly receipt: Receipt } | { readonly error: Error };

import type { HostKey } from '@impz/api';

// this host as its peers know it
export interface HostSelf {
  readonly issuer: string;
  readonly key: HostKey;
}

export interface TrustedIssuer {
  readonly issuer: string;
  readonly kind: 'host';
  readonly name: string;
  readonly keys: readonly HostKey[];

  // where a move to this host goes, or null when the host was trusted with none
  readonly url: string | null;

  // whether an imp that this host moves here keeps its grants
  readonly isGrantsKept: boolean;
  readonly createdAt: Date;
}

export type WantedTrust = Pick<TrustedIssuer, 'name' | 'url' | 'isGrantsKept'> & {
  readonly key: HostKey;
};

export interface PeerRead {
  readonly signal: AbortSignal;
  readonly end: () => void;
}

// A component a signature covers: a header or a derived component such as `@method`. `isReq`
// marks one that a response takes from the request it answers.
export interface CoveredComponent {
  readonly name: string;
  readonly isReq: boolean;
}

export type SignatureParam = readonly [key: string, value: string | number];

export interface SignatureInput {
  readonly components: readonly CoveredComponent[];
  readonly params: readonly SignatureParam[];

  // the member's value as sent, which the last line of the signature base repeats
  readonly text: string;
}

// The parts of a message that a covered component reads. A request has a method and a target URI,
// a response a status.
export interface SignedMessage {
  readonly method?: string;
  readonly targetUri?: string;
  readonly status?: number;
  readonly headers: Pick<Headers, 'get'>;
}

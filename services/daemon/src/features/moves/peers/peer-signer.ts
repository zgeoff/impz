import type { TrustedIssuer } from '../trust/types';

// What a host needs to sign its requests to a peer and to check the peer's answers: its own issuer
// and signing function, and the trusted issuers' keys, read at each call.
export interface PeerSigner {
  readonly issuer: string;
  readonly sign: (bytes: Uint8Array) => Uint8Array;
  readonly readIssuer: (issuer: string) => Promise<Pick<TrustedIssuer, 'keys' | 'name'> | null>;
  readonly now: () => number;
}

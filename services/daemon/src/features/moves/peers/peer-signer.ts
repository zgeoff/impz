import type { TrustedIssuerRecord } from '../../../platform/db/list-trusted-issuers';
import type { ImpQueries } from '../../../platform/db/open-database';

// What a host needs to sign its requests to a peer and to check the peer's answers: its own issuer
// and signing function, and the trusted issuers' keys, read at each call from `queries` when a
// transaction passes its own.
export interface PeerSigner {
  readonly issuer: string;
  readonly sign: (bytes: Uint8Array) => Uint8Array;
  readonly readIssuer: (
    issuer: string,
    queries?: ImpQueries,
  ) => Promise<TrustedIssuerRecord | null>;
  readonly now: () => number;
}

import type { GrantFilter } from '@impz/api';

// one request of a guest, on its way out
export interface OutgoingRequest {
  readonly host: string;
  readonly method: string;
  readonly path: string;
}

// what the broker fills in for one request
export interface Credential {
  readonly secretName: string;
  readonly header: string;
  readonly value: string;

  readonly upstream: string | null;

  readonly identity: boolean;

  readonly filter: GrantFilter | null;

  readonly oauth: { readonly refreshedAt: number | null } | null;

  // the installation token behind `value`, and the way to say the upstream refused it
  readonly installation: {
    readonly token: string;

    // forgets the token; with `canRetry`, mints another and answers whether it got one
    readonly reject: (canRetry: boolean) => Promise<boolean>;
  } | null;

  // whether the imp still holds the grant this credential was read under, and its filter still
  // covers the request; mints and refreshes nothing
  readonly probeCurrent: () => Promise<boolean>;
}

// A grant of a github-app secret whose token could not be minted: GitHub's status and message
export interface MintRefusal {
  readonly mintFailed: {
    readonly status: number | null;
    readonly message: string;
  };
}

export interface Credentials {
  // For one request: reads the grant again each time. Null when no grant serves the host. A request
  // outside a github-app grant's filter gets a credential with no value, and mints no token.
  readonly readCredential: (
    impID: string,
    request: Readonly<OutgoingRequest>,
  ) => Promise<Credential | MintRefusal | null>;

  // the names of the variables that a guest's programs get for its grants; null when it has none
  readonly listVariables: (impID: string) => Promise<readonly string[] | null>;

  // whether a live grant of this imp serves the host; waits for no imp
  readonly isGranted: (impID: string, host: string) => Promise<boolean>;
}

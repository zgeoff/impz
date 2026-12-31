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

  // the grant limits methods or paths, so the request may name no other method in a header
  readonly isFiltered: boolean;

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

// A grant that serves the host, with a filter that doesn't cover the request; no token is minted
interface FilterRefusal {
  readonly outsideFilter: true;
}

export type FoundCredential = Credential | MintRefusal | FilterRefusal | null;

export interface Credentials {
  // For one request: reads the grant again each time. Null when no grant serves the host.
  readonly readCredential: (
    impID: string,
    request: Readonly<OutgoingRequest>,
  ) => Promise<FoundCredential>;

  // the names of the variables that a guest's programs get for its grants; null when it has none
  readonly listVariables: (impID: string) => Promise<readonly string[] | null>;

  // whether a live grant of this imp serves the host; waits for no imp
  readonly isGranted: (impID: string, host: string) => Promise<boolean>;
}

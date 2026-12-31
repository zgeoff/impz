import type { Refused } from '../../../core/tables/refused';

// one request of a guest, on its way out
export interface OutgoingRequest {
  readonly host: string;
  readonly method: string;
  readonly path: string;
}

// The credential for one request, ready to send. Hand the same object back to rejectCredential.
export interface Completed {
  // the name of the secret, for the audit
  readonly secret: string;

  // to set on the request, in place of what the guest sent under these names
  readonly headers: Readonly<Record<string, string>>;

  // where to send it, which may differ from the host that the guest asked for
  readonly origin: string;

  // the far side also wants proof of which imp asks
  readonly wantsIdentity: boolean;

  // the grant limits methods or paths, so the request may name no other method in a header
  readonly isFiltered: boolean;
}

export interface Credentials {
  // For one request: reads the grant again each time. Null when no grant serves the host.
  // Refuses with FORBIDDEN when the grant's filter leaves the request out, and with BAD_GATEWAY
  // when there is no token to send, such as after GitHub refused to mint one.
  readonly readCredential: (
    impID: string,
    request: Readonly<OutgoingRequest>,
  ) => Promise<Completed | Refused | null>;

  // the far side said 401: whether the request may go once more with a new credential
  readonly rejectCredential: (credential: Completed) => Promise<boolean>;

  // the names of the variables that a guest's programs get for its grants; null when it has none
  readonly listVariables: (impID: string) => Promise<readonly string[] | null>;

  // whether a live grant of this imp serves the host; waits for no imp
  readonly isGranted: (impID: string, host: string) => Promise<boolean>;
}

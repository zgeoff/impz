import type { Check, HostCheck } from '@impz/daemon/host/core/ask';
import type { HostPart } from '@impz/daemon/host/core/host-part';
import type { WritableImp } from '@impz/daemon/host/core/imp';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { OpenTables } from '@impz/daemon/host/core/tables';
import type { ImpID, Log, Trx } from '@impz/daemon/host/core/types';
import type { ApiPart } from '../api/api-part';
import type { Core } from '../core/core';
import type { Feature } from '../core/feature';
import type { Imps } from '../core/imps';
import type { Left, StoredPart } from '../core/part';
import type { SecretRef } from './types';

// methods and paths that a grant is limited to; null for a half that has no limit
export interface GrantFilter {
  readonly methods: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

// only a "github-app" secret has a scope, and needs one
export interface GrantScope {
  readonly on: 'repositories';
  readonly owner: string;
  readonly repositories: readonly string[] | 'all';
}

export interface Grant {
  readonly secret: SecretRef;

  // null allows the secret's whole host
  readonly filter: GrantFilter | null;
  readonly scope: GrantScope | null;
}

// The service runs both in the transaction of the write: the caller's rights on the imp first, and
// then its right to give the generation of the secret that the service read there.
export interface GrantCheck {
  readonly imp: Check;
  readonly secret: (secret: SecretRef) => Check;
}

export interface GrantRef {
  readonly impID: ImpID;
  readonly secret: string;
  readonly by: GrantCheck;
}

export interface NewGrant extends GrantRef {
  // left out keeps the filter that is there
  readonly filter?: GrantFilter | null;
  readonly scope?: GrantScope;

  // the binding that the caller means: CONFLICT when the secret has another by now
  readonly generation?: string;
}

export interface Grants {
  readonly addGrant: (grant: NewGrant) => Promise<Refused | null>;

  // works on a claimed imp too
  readonly removeGrant: (grant: GrantRef) => Promise<Refused | null>;

  // live ones only: the grant's generation is the secret's
  readonly listGrants: (id: ImpID, trx?: Trx) => Promise<readonly Grant[]>;

  // the names of the variables that a guest's programs get for its grants; null when it has none
  readonly listVariables: (id: ImpID) => Promise<readonly string[] | null>;

  // whether a live grant of this imp serves the host; waits for no imp
  readonly isGranted: (id: ImpID, host: string) => Promise<boolean>;

  // for createImp's "also" in a fork
  readonly copyGrants: (
    trx: Trx,
    from: ImpID,
    to: WritableImp,
    mayGrant: (secret: SecretRef) => boolean,
  ) => Promise<readonly Left[]>;

  // with no proof, so also from a claimed imp; null takes every grant
  readonly dropGrants: (
    trx: Trx,
    imps: readonly ImpID[],
    secrets: readonly string[] | null,
  ) => Promise<void>;

  // tells the followers, after the commit
  readonly applyGrants: () => Promise<void>;

  // the listener is waited for, with no lock of this service held
  readonly followGrants: (listener: () => Promise<void>) => () => void;
}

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

export interface SecretDefinition {
  readonly name: string;
  readonly kind: string;

  // the hosts that it serves, and the headers that it fills in
  readonly rules: readonly SecretRule[];
  readonly variables: readonly string[];
}

export interface SecretRule {
  readonly host: string;
  readonly header: string;

  // also send a token that names the imp; refused while the host has no issuer for one
  readonly wantsIdentity?: true;
}

export interface NewSecret extends SecretDefinition {
  readonly value: string;

  // other rules or another kind under a name that exists: drops every grant of the old one
  readonly isNewBinding: boolean;
}

// never has a value in it
export interface SecretStatus extends SecretDefinition {
  readonly state: 'ready' | 'needs_login' | 'failed';
  readonly why: string | null;
}

export interface Secrets {
  readonly addSecret: (secret: NewSecret, by: HostCheck) => Promise<SecretStatus | Refused>;
  readonly listSecrets: () => Promise<readonly SecretStatus[]>;
  readonly refreshSecret: (name: string, by: HostCheck) => Promise<SecretStatus | Refused>;
  readonly removeSecret: (name: string, by: HostCheck) => Promise<Refused | null>;
  readonly readSecretRef: (trx: Trx, name: string) => Promise<SecretRef | null>;

  // for one request: reads the grant again each time; null when no grant serves the host
  readonly readCredential: (
    id: ImpID,
    request: OutgoingRequest,
  ) => Promise<Completed | Refused | null>;

  // the far side said 401: whether the request may go once more with a new credential
  readonly rejectCredential: (credential: Completed) => Promise<boolean>;
}

// one object is both interfaces, and the part of the list
export interface SecretsAndGrants extends Feature, ApiPart, Grants, Secrets {
  readonly part: StoredPart;

  // definitions with no values
  readonly hostPart: HostPart;
}

// adapter: a folder that only impd reads, with one value in each file
export interface SecretFiles {
  readonly write: (value: string) => Promise<string>;
  readonly read: (file: string) => Promise<string | null>;
  readonly remove: (file: string) => Promise<void>;
  readonly list: () => Promise<readonly string[]>;
  readonly setAside: (file: string) => Promise<void>;
}

export interface FreshToken {
  readonly value: string;
  readonly refreshToken: string | null;
  readonly expiresAtMs: number | null;

  // the repositories that it reaches, by the name that was asked for
  readonly repositoryIDs: Readonly<Record<string, number>>;
}

// adapter: the calls to OAuth providers and to GitHub
export interface TokenHost {
  readonly makeToken: (
    secret: SecretDefinition,
    value: string,
    scope: GrantScope | null,
  ) => Promise<FreshToken | Refused>;
}

export interface SecretsAndGrantsDeps {
  readonly imps: Pick<Imps, 'readImp' | 'writeImp'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly nowMs: () => number;
  readonly files: SecretFiles;
  readonly tokenHost: TokenHost;
  readonly log: Log;

  // IMP_IDENTITY_ISSUER is set
  readonly isIdentityOn: boolean;
}

import type { Check, HostCheck } from '../core/ask';
import type { Core } from '../core/core';
import type { Feature } from '../core/feature';
import type { HostPart } from '../core/host-part';
import type { Imp, ImpChange, Owner } from '../core/imp';
import type { ImpName, Imps } from '../core/imps';
import type { Refused } from '../core/refused';
import type { OpenTables } from '../core/tables';
import type { ImpID, Json, Stop, Trx } from '../core/types';
import type { ImageCheck, SecretRef } from './types';

export type PrincipalKind =
  | 'token'
  | 'dashboard'
  | 'ssh'
  | 'tailnet'
  | 'oauth'
  | 'service'
  | 'host'
  | 'imp';

export type Scope = 'read' | 'exec' | 'manage';

// one right: a scope over the imps that its patterns match, or over the host
export interface AccessGrant {
  readonly scope: Scope;
  readonly on: 'imps' | 'host';
  readonly names: readonly string[];
  readonly projects: readonly string[] | null;
  readonly labels: Readonly<Record<string, string>>;
}

export interface Principal {
  // an issuer and a subject; a name is only for messages
  readonly id: Owner;
  readonly kind: PrincipalKind;
  readonly display: string;
  readonly grants: readonly AccessGrant[];

  // secrets that it may give to imps
  readonly grantable: readonly SecretRef[];
  readonly imagePrefix: string | null;
  readonly credentialID: string;

  // false for one that has no stable ID, such as the root token
  readonly canOwn: boolean;

  // each ID whose removal ends this caller
  readonly endedBy: readonly string[];
  readonly expiresAtMs: number | null;
}

export interface Caller {
  readonly principal: Principal;

  // Aborts when a credential in "endedBy" is removed or loses a right, also for a call that was
  // still opening.
  readonly ended: Stop;
}

// what a way in may read of a request; the API server fills it, and a client can set none of it
export interface RequestFacts {
  readonly listener: 'api' | 'public';
  readonly bearer: string | null;

  // each one of that name: a browser may send two
  readonly sessionCookies: readonly string[];

  // false for a path that no browser page calls
  readonly takesCookies: boolean;
  readonly isSameOrigin: boolean;
  readonly peerAddress: string;

  // Set for a call that impd makes for a caller, as the MCP server does. It then is the caller, and
  // no way in is asked.
  readonly inProcess: Caller | null;
}

// One kind of credential. The feature that owns another kind than a token, an SSH key or a tailnet
// identity adds it.
export interface WayIn {
  readonly kinds: readonly PrincipalKind[];
  readonly on: readonly RequestFacts['listener'][];

  // null: the request tries no credential of this kind, so the next way in is asked. Refused: it
  // tried one and failed, and nobody else is asked.
  readonly findPrincipal: (request: RequestFacts) => Promise<Principal | Refused | null>;

  // the principal with the rights that its rows hold in this transaction
  readonly readLive: (trx: Trx, principal: Principal) => Promise<Principal | Refused>;
}

export interface ImpNeed {
  readonly scope: Scope;

  // the imp after the change: one grant must cover it before and after
  readonly change?: Pick<ImpChange, 'name' | 'project' | 'labels'>;

  // the call copies the imp or sends it away
  readonly isCopied?: true;
}

export interface Tokens {
  readonly findBySecret: (secret: string) => Principal | null;
  readonly findByID: (id: string) => Principal | null;
  readonly readLive: (trx: Trx, id: string) => Promise<Principal | Refused>;
}

export interface ApiCall {
  readonly procedure: string;
  readonly caller: Owner;
  readonly impID: ImpID | null;
  readonly input: Json;

  // null for a call that was let through
  readonly refusedWith: string | null;
}

export type ImpPlace = Pick<Imp, 'name' | 'project' | 'labels'>;

export interface Access extends Feature {
  readonly findCaller: (request: RequestFacts) => Promise<Caller | Refused>;
  readonly findKeyCaller: (publicKey: string) => Promise<Caller | Refused>;

  // on the values it is given, with no read
  readonly decideImp: (caller: Caller, imp: Imp | null, need: ImpNeed) => Refused | null;

  // the same decision for the write, on the caller's rows and the imp of that transaction
  readonly checkImp: (caller: Caller, need: ImpNeed) => Check;

  // "manage" on an imp with the new imp's name, project and labels
  readonly checkCreate: (caller: Caller) => Check;
  readonly checkGrant: (caller: Caller, secret: SecretRef) => Check;
  readonly checkHost: (caller: Caller, scope: 'read' | 'manage') => HostCheck;

  // Which secrets a copy that this caller makes may bring: every one for a caller with full rights,
  // and none for any other that may copy.
  readonly readGrantable: (trx: Trx, caller: Caller) => Promise<(secret: SecretRef) => boolean>;

  // the same decision for an image, by the prefix that a token may write
  readonly checkImage: (caller: Caller, scope: 'read' | 'manage') => ImageCheck;

  // for lists, events and errors that name other imps
  readonly canSee: (caller: Caller, imp: Imp) => boolean;

  // for a row that outlived its imp: judged by where the imp was last
  readonly canSeeRow: (caller: Caller, was: ImpPlace) => boolean;

  // whether a caller could reach an imp of this name, before anybody reads whether there is one
  readonly couldReach: (caller: Caller, name: ImpName) => boolean;

  // for the features that own other credentials; throws once core.start has begun
  readonly addWayIn: (way: WayIn) => void;

  // for sign-in, which turns a token into a browser session
  readonly tokens: Tokens;

  // for the feature that owns another kind of credential, after it removed or narrowed one
  readonly endCredential: (id: string) => void;

  // never awaited, and never fails the call
  readonly recordCall: (call: ApiCall) => void;

  // the hashes and rights of tokens, for a backup of the whole host
  readonly hostPart: HostPart;
}

// the ways in that this service has itself; each failed lookup gives no identity
export interface AccessAdapters {
  readonly findTailnetUser: (address: string) => Promise<string | null>;

  // the lines of the host's own "authorized_keys", read again at each call
  readonly readAuthorizedKeys: () => Promise<readonly string[]>;
}

export interface AccessSettings {
  // a hash, to compare with
  readonly rootTokenHash: string;

  // the rights of each tailnet user or tag, as the operator wrote them
  readonly tailnetRules: Readonly<Record<string, readonly AccessGrant[]>>;
}

export interface AccessNeeds {
  readonly imps: Pick<Imps, 'listImps'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly issuer: string;
  readonly nowMs: () => number;
  readonly adapters: AccessAdapters;
  readonly settings: AccessSettings;

  // three functions of secrets and grants, joined in the feature list
  readonly readSecretRef: (trx: Trx, name: string) => Promise<SecretRef | null>;
  readonly dropGrants: (
    trx: Trx,
    imps: readonly ImpID[],
    secrets: readonly string[],
  ) => Promise<void>;
  readonly applyGrants: () => Promise<void>;
}

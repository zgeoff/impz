// Words that two services share. No service imports another.
import type { Owner } from '@impz/daemon/host/core/imp';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { FilesID, Stop, Trx } from '@impz/daemon/host/core/types';

// A new binding of a secret gets a new generation. A name alone never identifies one.
export interface SecretRef {
  readonly name: string;
  readonly generation: string;
}

export interface Image {
  // what a create takes
  readonly files: FilesID;

  // image: from a registry or a build. template: from an imp.
  readonly kind: 'image' | 'template';

  // the first is the one it was made under
  readonly names: readonly string[];
  readonly aliases: readonly string[];
  readonly ref: string;

  // of the registry's manifest, or impd's own; not the digest of the files
  readonly digest: string;
  readonly arch: string;

  // for a template
  readonly sourceImp: string | null;
  readonly lastUsedAtMs: number;

  // a new imp's disk is never smaller
  readonly diskBytes: number;
}

// what the caller asks for, as it wrote it
export interface ImageAsk {
  readonly does: 'add' | 'pin';
  readonly name: string;

  // null for "pin": the held image has it
  readonly ref: string | null;
}

// decides on the request and on the image that has the name now, inside the write
export type ImageCheck = (trx: Trx, ask: ImageAsk, held: Image | null) => Promise<Refused | null>;

export type PrincipalKind =
  | 'token'
  | 'dashboard'
  | 'ssh'
  | 'tailnet'
  | 'oauth'
  | 'service'
  | 'host';

export type Scope = 'read' | 'exec' | 'manage';

// one right: a scope over the imps that its patterns match, or over the host
export interface AccessGrant {
  readonly scope: Scope;
  readonly on: 'imps' | 'host';

  // null: any. Names with no projects match only imps with no project.
  readonly names: readonly string[] | null;
  readonly projects: readonly string[] | null;
  readonly owners: readonly Owner[] | null;
  readonly labels: Readonly<Record<string, string>>;
}

export interface Principal {
  // an issuer and a subject; a name is only for messages
  readonly id: Owner;
  readonly kind: PrincipalKind;
  readonly display: string;
  readonly leaseDisplay: string;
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

  // The ID in "endedBy" that is neither a token's nor an SSH key's, such as a dashboard session's.
  // The way in that made the principal says whether it still holds, in the transaction of a write.
  readonly ownCredential?: {
    readonly id: string;
    readonly readLive: (trx: Trx) => Promise<boolean>;
  };
}

export interface Caller {
  readonly principal: Principal;

  // Aborts when a credential in "endedBy" is removed or loses a right, also for a call that was
  // still opening.
  readonly ended: Stop;
}

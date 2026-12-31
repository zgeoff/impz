import type { AccessGrant, ForbiddenReason, ImpAttributes, PrincipalId, Scope } from '@impz/api';
import type { ImpQueries } from '../db/open-database';

// A secret a call grants or revokes. `generation` is its current generation, or null when no such
// secret exists, which no grantable entry matches.
interface GrantSecret {
  readonly name: string;
  readonly generation: string | null;
}

export interface GrantableSecret {
  readonly name: string;
  readonly generation: string;
}

export interface Principal {
  readonly id: PrincipalId;
  readonly kind: 'token' | 'dashboard' | 'ssh' | 'tailnet' | 'oauth' | 'service' | 'host' | 'imp';

  // for messages and the audit log
  readonly display: string;

  // how a lease names its holder; it can differ from `display`, such as a node name in place of a
  // login
  readonly leaseDisplay: string;
  readonly grants: readonly AccessGrant[];

  // empty for oauth and service
  readonly grantable: readonly GrantableSecret[];
  readonly imageRefPrefix: string | null;

  // the ID that proved the identity, for the audit log
  readonly credentialId: string;

  // every token, grant or SSH key ID whose removal ends the principal; an OAuth grant that an imp
  // token approved ends when either goes
  readonly revokedBy: readonly string[];
  readonly expiresAt: number | null;

  // The ID in `revokedBy` that names neither a token nor an SSH key, such as a dashboard session's
  // or an OAuth grant's. The way in that knows the credential answers whether it still holds, when a
  // write asks again in its transaction, which `queries` reads.
  readonly ownCredential?: {
    readonly id: string;
    readonly readLive: (queries: Pick<ImpQueries, 'selectFrom'>) => Promise<boolean>;
  };

  // set for an `imp` principal; a `self` grant reads it
  readonly impId: string | null;

  // false for a tagged tailnet node with no stable ID: a later node can take its name, so the imps
  // it creates have no owner
  readonly canOwn: boolean;
}

// who a call is recorded against
export type AuditActor = Pick<Principal, 'kind' | 'display'>;

// `any` is a call that touches no imp, such as whoami
export type Target =
  | { readonly on: 'any' }

  // host settings, tokens, system info, a host-wide exec
  | { readonly on: 'host' }

  // An existing imp. `becomes` is the imp after an imps.update, and null for any other call.
  // `forksOrMoves` marks a fork's source and a move's imp, which a caller that may grant secrets
  // never touches.
  | {
      readonly on: 'imps';
      readonly imps: readonly ImpAttributes[];
      readonly becomes: ImpAttributes | null;
      readonly forksOrMoves?: true;
    }

  // a new imp, from create or fork; its owner is the caller
  | { readonly on: 'create'; readonly creates: Omit<ImpAttributes, 'id' | 'owner'> }

  // An image call. `name` is the image's name and `sourceImp` the imp an image is made from, if
  // any. `held` marks a call on an image the host already holds, such as a pin, whose `ref` is the
  // held image's ref, or null when none is held.
  | {
      readonly on: 'image';
      readonly name: string;
      readonly ref: string | null;
      readonly sourceImp: ImpAttributes | null;
      readonly held: boolean;
    }
  | {
      readonly on: 'grant';
      readonly imps: readonly ImpAttributes[];
      readonly secret: GrantSecret;
    }

  // A peer's move call. `isAllowedNow` comes from the move's own phase table, and
  // `survivesExpiry` is true for the calls that run on an expired ticket: an `abort`, and a
  // `commit` that already took effect.
  | {
      readonly on: 'move';
      readonly peer: PrincipalId;
      readonly ticketPeer: PrincipalId;
      readonly expiresAt: number;
      readonly isAllowedNow: boolean;
      readonly survivesExpiry: boolean;
    };

export interface AccessRequest {
  readonly principal: Principal;
  readonly scope: Scope;
  readonly target: Target;

  // epoch ms; decide() refuses a principal past expiresAt
  readonly now: number;
}

// `by` is null for a `move` target
export type Decision =
  | { readonly allowed: true; readonly by: AccessGrant | null }
  | {
      readonly allowed: false;
      readonly message: string;
      readonly reason: ForbiddenReason | null;
      readonly closest: AccessGrant | null;
    };

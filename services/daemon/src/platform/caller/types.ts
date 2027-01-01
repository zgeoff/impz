import type { AccessGrant, PrincipalId } from '@impz/api';
import type { ImpQueries } from '../db/open-database';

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

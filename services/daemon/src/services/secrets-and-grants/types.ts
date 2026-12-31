import type { Secret, SecretAdd, SecretAdded } from '@impz/api';
import type { LiveGuard } from '../../platform/db/types';
import type { Credentials } from './credentials/types';
import type { Grants } from './grants/types';
import type { GrantedHost } from './storage/types';

export interface SecretStore {
  readonly addSecret: (input: Readonly<SecretAdd>, guard?: LiveGuard) => Promise<SecretAdded>;

  // `canSee` says by ID which granted imps the caller may see; a secret names no other imp
  readonly listSecrets: (canSee: (impId: string) => boolean) => Promise<Secret[]>;

  readonly refreshSecret: (name: string, guard?: LiveGuard) => Promise<Secret>;
  readonly removeSecret: (name: string, guard?: LiveGuard) => Promise<void>;
}

// The one owner of the host's secrets, of the grants on them, and of the tokens made from them.
export interface SecretsAndGrants extends Grants, SecretStore, Credentials {
  // each host that a live grant of any imp serves
  readonly listGrantedHosts: () => Promise<readonly GrantedHost[]>;

  // after a 401 to an oauth secret's token: whether to send the request again
  readonly refreshAfterRejection: (
    secretName: string,
    refreshedAt: number | null,
  ) => Promise<boolean>;

  readonly startRefreshes: () => void;

  // refuses new refreshes, and waits for one under way to store its token
  readonly stopRefreshes: () => Promise<void>;
}

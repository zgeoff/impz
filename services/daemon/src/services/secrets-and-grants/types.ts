import type { ImpAttributes, Secret, SecretAdd, SecretAdded } from '@impz/api';
import type { Refused } from '../../core/tables/refused';
import type { HostCheck } from '../../core/write-imp/ask';
import type { Credentials } from './credentials/types';
import type { Grants } from './grants/types';
import type { GrantedHost } from './storage/types';

// `by` checks the caller in the transaction of the write; a call from impd itself passes none.
export interface SecretStore {
  readonly addSecret: (
    input: Readonly<SecretAdd>,
    by?: HostCheck,
  ) => Promise<SecretAdded | Refused>;

  // `canSee` says which granted imps the caller may see; a secret names no other imp
  readonly listSecrets: (
    canSee: (imp: Readonly<ImpAttributes>) => boolean,
  ) => Promise<readonly Secret[]>;

  readonly refreshSecret: (name: string, by?: HostCheck) => Promise<Secret | Refused>;
  readonly removeSecret: (name: string, by?: HostCheck) => Promise<Refused | null>;
}

export type SecretsAndGrantsCalls = Grants & SecretStore;

// The one owner of the host's secrets, of the grants on them, and of the tokens made from them.
export interface SecretsAndGrants extends Grants, SecretStore, Credentials {
  // each host that a live grant of any imp serves
  readonly listGrantedHosts: () => Promise<readonly GrantedHost[]>;

  readonly startRefreshes: () => void;

  // refuses new refreshes, and waits for one under way to store its token
  readonly stopRefreshes: () => Promise<void>;
}

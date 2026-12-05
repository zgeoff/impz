import type { Grant, Secret } from '@impz/api';
import type { GrantAuthority, GrantOptions } from '../platform/db/create-checked-grant';

export interface ImpGrants {
  readonly addGrant: (
    impName: string,
    secretName: string,
    authority?: Readonly<GrantAuthority> | null,
    options?: Readonly<GrantOptions>,
  ) => Promise<void>;
  readonly listSecrets: (canSee: (impId: string) => boolean) => Promise<Secret[]>;
  readonly listGrantDetails: (impName: string) => Promise<Grant[]>;
}

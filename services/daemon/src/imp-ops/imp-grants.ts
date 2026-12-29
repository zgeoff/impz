import type { Grant, Secret } from '@impz/api';
import type { GrantAuthority, GrantOptions } from '../platform/db/create-checked-grant';
import type { RemoveReceivedGrants } from '../platform/db/create-grant-writer';
import type { ImpTarget } from '../platform/db/read-imp-by-target';

export interface ImpGrants {
  readonly addGrant: (
    target: ImpTarget,
    secretName: string,
    authority?: Readonly<GrantAuthority> | null,
    options?: Readonly<GrantOptions>,
  ) => Promise<void>;
  readonly removeReceivedGrants: RemoveReceivedGrants;
  readonly listSecrets: (canSee: (impId: string) => boolean) => Promise<Secret[]>;
  readonly listGrantDetails: (target: ImpTarget) => Promise<Grant[]>;
}

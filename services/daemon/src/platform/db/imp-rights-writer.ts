import type { EgressPolicy } from '@impz/api';
import type { Principal } from '../caller/types';
import type { PinnedGrant, RepoPinOutcome, SeenRepo } from './check-repo-pins';
import type {
  GrantOutcome,
  RevokeOutcome,
  createCheckedGrant,
  removeCheckedGrant,
} from './create-checked-grant';
import type { ForkAuthority, ForkGrantsOutcome } from './create-fork-grants';
import type { ImpRecord, StoredPublicAuth } from './list-imps';
import type { ImpTarget } from './read-imp-by-target';
import type { ClaimToken } from './types';
import type { JoinedTransaction } from './with-imp-transaction';

export interface ImpRightsTarget {
  readonly id: string;
  readonly name: string;
  readonly project?: string | null | undefined;
}

export interface ImpRightsCaller {
  readonly caller?: Readonly<Principal> | undefined;
  readonly checkHeld?: ImpTarget['checkHeld'];
  readonly now: () => number;
}

export type RemoveClaimedGrants = (
  imp: Readonly<ImpRightsTarget>,
  token: ClaimToken,
  joined?: JoinedTransaction,
) => Promise<string[]>;

type AddOptions = Omit<Parameters<typeof createCheckedGrant>[1], 'impId' | 'live'>;

type RemoveOptions = Omit<Parameters<typeof removeCheckedGrant>[3], 'live'>;

export interface ImpRightsWriter {
  readonly writePolicy: (
    imp: Readonly<ImpRightsTarget>,
    policy: EgressPolicy,
    caller?: ImpRightsCaller,
  ) => Promise<EgressPolicy>;
  readonly writeExposure: (
    imp: Readonly<ImpRightsTarget>,
    exposure: StoredPublicAuth | null,
    caller?: ImpRightsCaller,
  ) => Promise<ImpRecord>;
  readonly addGrant: (
    imp: Readonly<ImpRightsTarget>,
    options: AddOptions,
    caller: ImpRightsCaller,
    token?: ClaimToken,
  ) => Promise<GrantOutcome>;
  readonly removeGrant: (
    imp: Readonly<ImpRightsTarget>,
    secret: string,
    options: RemoveOptions,
    caller: ImpRightsCaller,
  ) => Promise<RevokeOutcome>;
  readonly copyForkGrants: (
    sourceId: string,
    fork: Readonly<ImpRightsTarget>,
    authority: Readonly<ForkAuthority> | null,
  ) => Promise<ForkGrantsOutcome>;
  readonly removeClaimedGrants: RemoveClaimedGrants;
  readonly checkRepoPins: (
    grant: Readonly<PinnedGrant>,
    seen: readonly SeenRepo[],
  ) => Promise<RepoPinOutcome>;
}

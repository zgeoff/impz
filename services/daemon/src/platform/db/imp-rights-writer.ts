import type { EgressPolicy } from '@impz/api';
import type { Principal } from '../caller/types';
import type { ImpRecord, StoredPublicAuth } from './list-imps';
import type { ImpTarget } from './read-imp-by-target';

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
}

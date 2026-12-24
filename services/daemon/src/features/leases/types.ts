import type { Caller, Imp, ImpID } from '../../core/types';

export interface LeaseRow {
  readonly impID: ImpID;

  // the holder's stored ID, or LEGACY_PRINCIPAL
  readonly principal: string;
  readonly label: string;

  // how the API names the holder
  readonly display: string;

  // null never ends
  readonly until: number | null;
  readonly createdAt: number;
}

export interface LeaseTables {
  readonly imp_leases: LeaseRow;
}

export type LeaseHolder = Pick<Caller, 'isOwnerOf'> & NonNullable<Caller['owner']>;

export interface NamedLease {
  readonly imp: Imp;
  readonly lease: LeaseRow;
}

import type { ImpAttributes } from '@impz/api';
import type { Caller } from '../../api/types';
import type { StopWrite } from '../../core/life/stop/types';
import type { Refused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { ImpID, Trx } from '../../core/tables/types';
import type { WritableImp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { Rows } from './generated-tables';

export type LeaseRow = Rows['perImp']['imp_leases'];

export type Principal = Caller['principal'];

type Placement = ImpAttributes & { readonly isHidden: boolean };

interface Released {
  readonly released: number;
}

export interface LeaseDeps {
  readonly openTables: OpenTables<Rows['perImp']>;
  readonly transact: <T>(
    work: (trx: Trx, atMs: number) => Promise<T | Refused>,
    joined?: Parameters<StopWrite>[0],
  ) => Promise<T | Refused>;
  readonly transactForcedStop: <T>(
    id: ImpID,
    joined: Parameters<StopWrite>[0],
    work: (trx: Trx, atMs: number, imp: WritableImp) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
  readonly writeImp: ImpWriter['writeImp'];
  readonly appendChange: (
    trx: Trx,
    id: ImpID,
    reason: 'held' | 'released',
    detail?: Released,
  ) => Promise<void>;
  readonly withImp: <T>(
    id: ImpID,
    work: (start: () => Promise<void>) => Promise<T>,
  ) => Promise<T | Refused>;
  readonly nowMs: () => number;
  readonly listImps: () => Promise<readonly Placement[]>;
  readonly toPrincipalSub: (stored: string) => string | null;
  readonly toLegacyPrincipal: (sub: string) => string;
  readonly logInfo: (
    name: string,
    message: string,
    fields: Readonly<Record<string, string>>,
    joined?: Parameters<StopWrite>[0],
  ) => void;
}

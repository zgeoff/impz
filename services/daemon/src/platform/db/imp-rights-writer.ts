import type { ImpQueries } from './open-database';
import type { ImpTransaction } from './with-imp-transaction';

export interface ImpRightsTarget {
  readonly id: string;
  readonly name: string;
  readonly project?: string | null | undefined;
}

interface ImpRightsOptions {
  readonly check?: (db: ImpQueries) => Promise<void>;
  readonly receivingTicket?: string | undefined;
}

export type ImpRightsWriter = <T>(
  imp: Readonly<ImpRightsTarget>,
  write: (trx: ImpTransaction, id: string, at: number) => Promise<T>,
  options?: ImpRightsOptions,
) => Promise<T>;

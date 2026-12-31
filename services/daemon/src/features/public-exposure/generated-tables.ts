import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'public-exposure',
  own: {},
  perImp: { exposures: 'part' },
} as const;

export interface Rows {
  readonly own: object;
  readonly perImp: TableRows<{
    exposures: { impID: 'imp_id'; auth: 'auth'; user: 'user'; hash: 'hash' };
  }>;
}

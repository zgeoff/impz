import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'leases',
  own: {},
  perImp: { imp_leases: 'stays' },
} as const;

export interface Rows {
  readonly own: object;
  readonly perImp: TableRows<{
    imp_leases: {
      impID: 'imp_id';
      holder: 'principal';
      label: 'label';
      display: 'display';
      untilMs: 'until';
      createdAtMs: 'created_at';
    };
  }>;
}

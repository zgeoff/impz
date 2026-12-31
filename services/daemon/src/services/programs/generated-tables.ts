import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'programs',
  own: {},
  perImp: { prepared_sessions: 'stays' },
} as const;

export interface Rows {
  readonly own: object;
  readonly perImp: TableRows<{
    prepared_sessions: { impID: 'imp_id'; generation: 'generation'; atMs: 'at_ms' };
  }>;
}

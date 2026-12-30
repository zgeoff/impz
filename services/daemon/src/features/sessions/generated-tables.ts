import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'sessions',
  own: {},
  perImp: { saved_sessions: 'stays', session_log_folders: 'stays' },
} as const;

export interface Rows {
  readonly own: object;
  readonly perImp: TableRows<{
    saved_sessions: { impID: 'imp_id'; run: 'run'; sessions: 'sessions' };
    session_log_folders: { impID: 'imp_id'; folder: 'folder'; legacy: 'legacy' };
  }>;
}

import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'sign-in',
  own: { ended_sessions: true },
  perImp: {},
} as const;

export interface Rows {
  readonly own: TableRows<{ ended_sessions: { id: 'id'; expiresAtMs: 'expires_at_ms' } }>;
  readonly perImp: object;
}

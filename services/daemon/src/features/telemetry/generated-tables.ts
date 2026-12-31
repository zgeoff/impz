import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'telemetry',
  own: { event_positions: true },
  perImp: {},
} as const;

export interface Rows {
  readonly own: TableRows<{ event_positions: { id: 'id'; position: 'position' } }>;
  readonly perImp: object;
}

import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'checkpoints',
  own: { checkpoint_pins: 'outlives' },
  perImp: {},
} as const;

export interface Rows {
  readonly own: TableRows<{
    checkpoint_pins: { caller: 'caller'; filesID: 'files_id'; impID: 'imp_id' };
  }>;
  readonly perImp: object;
}

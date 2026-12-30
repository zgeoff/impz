import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'guest-services',
  own: {},
  perImp: { saved_services: 'stays', unsettled_addresses: 'stays' },
} as const;

export interface Rows {
  readonly own: object;
  readonly perImp: TableRows<{
    saved_services: { impID: 'imp_id'; run: 'run'; services: 'services' };
    unsettled_addresses: {
      impID: 'imp_id';
      service: 'service';
      attempt: 'attempt';
      formerPort: 'former_port';
      kind: 'kind';
      mayHaveSent: 'may_have_sent';
    };
  }>;
}

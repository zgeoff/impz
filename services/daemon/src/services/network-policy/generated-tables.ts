import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'network-policy',
  own: { networks: true },
  perImp: { network_members: 'right', egress_policies: 'part' },
} as const;

export interface Rows {
  readonly own: TableRows<{ networks: { id: 'id'; name: 'name'; created_at: 'created_at' } }>;
  readonly perImp: TableRows<{
    network_members: { impID: 'imp_id'; network_id: 'network_id' };
    egress_policies: { impID: 'imp_id'; mode: 'mode'; allow: 'allow' };
  }>;
}

export type Right = 'network_members';

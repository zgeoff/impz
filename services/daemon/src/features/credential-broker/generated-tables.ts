import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'credential-broker',
  own: { broker_audit: 'outlives' },
  perImp: { broker_trust: 'stays' },
} as const;

export interface Rows {
  readonly own: TableRows<{
    broker_audit: {
      at: 'at';
      detail: 'detail';
      duration_ms: 'duration_ms';
      host: 'host';
      id: 'id';
      impID: 'imp_id';
      imp_labels: 'imp_labels';
      imp_name: 'imp_name';
      imp_owner_iss: 'imp_owner_iss';
      imp_owner_sub: 'imp_owner_sub';
      imp_project: 'imp_project';
      method: 'method';
      path: 'path';
      reason: 'reason';
      request_bytes: 'request_bytes';
      response_bytes: 'response_bytes';
      secret_name: 'secret_name';
      status: 'status';
    };
  }>;
  readonly perImp: TableRows<{ broker_trust: { impID: 'imp_id'; certificate: 'certificate' } }>;
}

import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'access',
  own: { tokens: true, token_ssh_keys: true, api_audit: 'outlives' },
  perImp: {},
} as const;

export interface Rows {
  readonly own: TableRows<{
    tokens: {
      created_at: 'created_at';
      grantable: 'grantable';
      grants: 'grants';
      id: 'id';
      image_ref_prefix: 'image_ref_prefix';
      imps: 'imps';
      name: 'name';
      scope: 'scope';
      secret_hash: 'secret_hash';
    };
    token_ssh_keys: {
      comment: 'comment';
      created_at: 'created_at';
      fingerprint: 'fingerprint';
      id: 'id';
      public_key: 'public_key';
      token_id: 'token_id';
    };
    api_audit: {
      actor: 'actor';
      actor_name: 'actor_name';
      at: 'at';
      detail: 'detail';
      duration_ms: 'duration_ms';
      id: 'id';
      impID: 'imp_id';
      imp_name: 'imp_name';
      imp_project: 'imp_project';
      outcome: 'outcome';
      procedure: 'procedure';
    };
  }>;
  readonly perImp: object;
}

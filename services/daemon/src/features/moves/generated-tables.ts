import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'moves',
  own: {
    send_tickets: 'outlives',
    receive_tickets: 'outlives',
    peer_nonces: true,
    trusted_issuers: true,
  },
  perImp: {},
} as const;

export interface Rows {
  readonly own: TableRows<{
    send_tickets: {
      id: 'id';
      impID: 'imp_id';
      impName: 'imp_name';
      impProject: 'imp_project';
      peer: 'peer';
      sentBy: 'sent_by';
      phase: 'phase';
      moveIndex: 'move_index';
      rights: 'rights';
      why: 'why';
      leftBehind: 'left_behind';
      createdAtMs: 'created_at_ms';
      changedAtMs: 'changed_at_ms';
      readAtMs: 'read_at_ms';
    };
    receive_tickets: {
      id: 'id';
      impID: 'imp_id';
      impName: 'imp_name';
      impProject: 'imp_project';
      peer: 'peer';
      phase: 'phase';
      opened: 'opened';
      why: 'why';
      leftBehind: 'left_behind';
      createdAtMs: 'created_at_ms';
      changedAtMs: 'changed_at_ms';
    };
    peer_nonces: { issuer: 'issuer'; nonce: 'nonce'; expiresAtMs: 'expires_at' };
    trusted_issuers: {
      issuer: 'issuer';
      kind: 'kind';
      name: 'name';
      keys: 'keys';
      url: 'url';
      isGrantsKept: 'is_grants_kept';
      createdAtMs: 'created_at';
    };
  }>;
  readonly perImp: object;
}

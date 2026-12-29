export const PART_COLUMNS = {
  tokens: {
    created_at: 'created_at',
    grantable: 'grantable',
    grants: 'grants',
    id: 'id',
    image_ref_prefix: 'image_ref_prefix',
    imps: 'imps',
    name: 'name',
    scope: 'scope',
    secret_hash: 'secret_hash',
  },
  token_ssh_keys: {
    comment: 'comment',
    created_at: 'created_at',
    fingerprint: 'fingerprint',
    id: 'id',
    public_key: 'public_key',
    token_id: 'token_id',
  },
  api_audit: {
    actor: 'actor',
    actor_name: 'actor_name',
    at: 'at',
    detail: 'detail',
    duration_ms: 'duration_ms',
    id: 'id',
    impID: 'imp_id',
    imp_name: 'imp_name',
    imp_project: 'imp_project',
    outcome: 'outcome',
    procedure: 'procedure',
  },
  imp_leases: {
    impID: 'imp_id',
    holder: 'principal',
    label: 'label',
    display: 'display',
    untilMs: 'until',
    createdAtMs: 'created_at',
  },
} as const;

export const TABLE_OWNERS = {
  tokens: { feature: 'access', rule: true },
  token_ssh_keys: { feature: 'access', rule: true },
  api_audit: { feature: 'access', rule: 'outlives' },
  imp_leases: { feature: 'leases', rule: 'stays' },
} as const;

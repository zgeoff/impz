export const PART_COLUMNS = {
  imp_leases: {
    impID: 'imp_id',
    holder: 'principal',
    label: 'label',
    display: 'display',
    untilMs: 'until',
    createdAtMs: 'created_at',
  },
} as const;

export const TABLE_OWNERS = { imp_leases: { feature: 'leases', rule: 'stays' } } as const;

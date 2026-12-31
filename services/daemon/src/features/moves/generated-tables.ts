import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'moves',
  own: { trusted_issuers: true },
  perImp: {},
} as const;

export interface Rows {
  readonly own: TableRows<{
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

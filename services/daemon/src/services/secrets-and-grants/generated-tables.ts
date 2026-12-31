import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'secrets-and-grants',
  own: { secrets: true, secret_file_removals: true },
  perImp: { grants: 'right' },
} as const;

export interface Rows {
  readonly own: TableRows<{
    secrets: {
      name: 'name';
      kind: 'kind';
      rules: 'rules';
      created_at: 'created_at';
      generation: 'generation';
      value_file: 'value_file';
      env: 'env';
      oauth: 'oauth';
      github_app: 'github_app';
    };
    secret_file_removals: { value_file: 'value_file'; created_at: 'created_at' };
  }>;
  readonly perImp: TableRows<{
    grants: {
      impID: 'imp_id';
      secret_name: 'secret_name';
      secret_generation: 'secret_generation';
      filter: 'filter';
      scope: 'scope';
      repo_pins: 'repo_pins';
    };
  }>;
}

export type Right = 'grants';

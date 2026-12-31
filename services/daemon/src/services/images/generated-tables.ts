import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'images',
  own: { image_file_metadata: true, image_names: true, image_aliases: true },
  perImp: {},
} as const;

export interface Rows {
  readonly own: TableRows<{
    image_file_metadata: {
      files_id: 'files_id';
      ref: 'ref';
      arch: 'arch';
      digest: 'digest';
      received_digest: 'received_digest';
      source_imp_id: 'source_imp_id';
      last_used_at: 'last_used_at';
    };
    image_names: { name: 'name'; ref: 'ref'; created_at: 'created_at' };
    image_aliases: { alias: 'alias'; name: 'name' };
  }>;
  readonly perImp: object;
}

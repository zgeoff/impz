import type { TableRows } from '../../core/tables/tables';

export const GENERATED_TABLES = {
  feature: 'images',
  own: { image_file_metadata: true },
  perImp: {},
} as const;

export interface Rows {
  readonly own: TableRows<{
    image_file_metadata: { files_id: 'files_id'; ref: 'ref'; arch: 'arch' };
  }>;
  readonly perImp: object;
}

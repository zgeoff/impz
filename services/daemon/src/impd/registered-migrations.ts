import { isCoreTable } from '../core/tables/open-table-catalog';
import { buildPartMigrations } from '../platform/db/build-part-migrations';
import { CORE_MIGRATIONS } from '../platform/db/run-migrations';
import { EXISTING_TABLES } from './existing-tables';
import { TABLE_OWNERS } from './generated-parts/part-columns';
import { PART_MIGRATIONS } from './generated-parts/part-migrations';

export const REGISTERED_MIGRATIONS = {
  ...CORE_MIGRATIONS,
  ...buildPartMigrations(
    CORE_MIGRATIONS,
    PART_MIGRATIONS,
    TABLE_OWNERS,
    (table) => isCoreTable(table) || EXISTING_TABLES.includes(table),
  ),
};

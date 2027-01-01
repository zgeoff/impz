import type { Selectable } from 'kysely';
import type { DB } from './db';

// One row of a table as a query answers it. Each part names its own rows with it.
export type TableRow<T extends keyof DB> = Selectable<DB[T]>;

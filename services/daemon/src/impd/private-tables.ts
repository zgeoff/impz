import type { DB } from '../platform/db/db';

// No row of these reaches a copy of the database that is kept or sent away. A row of `session` holds
// the token of a sign-in that is open.
export const PRIVATE_TABLES = ['session'] as const satisfies readonly (keyof DB)[];

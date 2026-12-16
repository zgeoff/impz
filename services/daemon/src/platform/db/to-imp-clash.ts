import { getErrorMessage } from '@impz/shared';
import { ImpClashError } from './imp-clash-error';

// SQLite names the column in its message: `UNIQUE constraint failed: imps.slot`. The name's index
// covers an expression, so it names the index: `UNIQUE constraint failed: index 'imps_project_name'`.
export function toImpClash(error: unknown): ImpClashError | null {
  const isUnique =
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'SQLITE_CONSTRAINT_UNIQUE';

  const message = isUnique ? getErrorMessage(error) : '';
  const match = /\bimps\.(?<column>\w+)/v.exec(message);
  const column = message.includes("index 'imps_project_name'") ? 'name' : match?.groups?.['column'];

  return column === undefined ? null : new ImpClashError(column);
}

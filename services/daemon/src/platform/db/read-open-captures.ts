import { readOpenOperations } from '@impz/durable';
import type { DurableQueries } from '@impz/durable';

export const CAPTURE_KIND = 'files.capture';

export function readOpenCaptures(db: DurableQueries) {
  return readOpenOperations(db, { kind: CAPTURE_KIND });
}

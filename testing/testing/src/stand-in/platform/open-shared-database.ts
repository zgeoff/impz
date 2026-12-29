import { Database } from 'bun:sqlite';
import { openHostDatabase } from '@impz/daemon/host/impd/open-host-database';

export function openSharedDatabase(path: string, now: () => number = Date.now) {
  return openHostDatabase(new Database(path), now);
}

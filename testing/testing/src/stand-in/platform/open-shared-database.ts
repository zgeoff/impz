import { Database } from 'bun:sqlite';
import { openDatabase } from '@impz/daemon/host/platform/db/open-database';

export function openSharedDatabase(path: string, now: () => number = Date.now) {
  return openDatabase(new Database(path), now);
}

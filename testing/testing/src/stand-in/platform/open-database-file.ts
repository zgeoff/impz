import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { openHostDatabase } from '@impz/daemon/host/impd/open-host-database';
import type { ImpDatabase } from '@impz/daemon/host/platform/db/open-database';

const WAL_VERSION = 2;
const ROLLBACK_JOURNAL_VERSION = 1;

// Reads the file into memory, so a test never syncs to disk or leaves a journal beside it. A file
// that was in WAL mode says so in bytes 18 and 19 of its header, which an in-memory database
// cannot enter, so the copy reads as a rollback-journal file.
export function openDatabaseFile(path: string, now: () => number): Promise<ImpDatabase> {
  const bytes = readFileSync(path);

  if (bytes[18] === WAL_VERSION && bytes[19] === WAL_VERSION) {
    bytes[18] = ROLLBACK_JOURNAL_VERSION;
    bytes[19] = ROLLBACK_JOURNAL_VERSION;
  }

  return openHostDatabase(Database.deserialize(bytes), now);
}

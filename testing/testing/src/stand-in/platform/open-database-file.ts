import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { openDatabase } from '@impz/daemon/host/platform/db/open-database';
import type { ImpDatabase } from '@impz/daemon/host/platform/db/open-database';

// Reads the file into memory, so a test never syncs to disk or leaves a journal beside it. A file
// that was in WAL mode names that mode in its header (bytes 18 and 19), which an in-memory
// database cannot enter, so the copy reads as a rollback-journal file.
export function openDatabaseFile(path: string, now: () => number): Promise<ImpDatabase> {
  const bytes = readFileSync(path);

  bytes[18] = 1;
  bytes[19] = 1;

  return openDatabase(Database.deserialize(bytes), now);
}

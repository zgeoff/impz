import { Database } from 'bun:sqlite';
import { openHostDatabase } from '@impz/daemon/host/impd/open-host-database';
import type { DirectImpDatabase } from '@impz/daemon/host/platform/db/open-database';

// the migrations take about 16 ms per database and a copy about 0.1 ms, so a
// test process migrates once
const TEMPLATE: { bytes?: Promise<Buffer> } = {};

export function openMigratedCopy(now: () => number = Date.now): Promise<DirectImpDatabase> {
  TEMPLATE.bytes ??= serializeMigratedDatabase();

  return TEMPLATE.bytes.then((bytes) => openHostDatabase(Database.deserialize(bytes), now));
}

async function serializeMigratedDatabase(): Promise<Buffer> {
  const sqlite = new Database(':memory:');

  const db = await openHostDatabase(sqlite, Date.now);

  const bytes = sqlite.serialize();

  await db.destroy();

  return bytes;
}

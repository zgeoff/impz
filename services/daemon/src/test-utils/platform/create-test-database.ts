import { onTestFinished } from 'bun:test';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import type { DirectImpDatabase } from '../../core/events/open-imp-database';

interface TestDatabase {
  readonly db: DirectImpDatabase;
}

export async function createTestDatabase(now?: () => number): Promise<TestDatabase> {
  const db = await openMigratedCopy(now);

  onTestFinished(() => db.destroy());

  return { db };
}

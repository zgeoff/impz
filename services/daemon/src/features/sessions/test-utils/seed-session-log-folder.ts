import { randomBytes } from 'node:crypto';
import { createSessionFolders } from '../../../drivers/session-logs/create-session-folders';
import type { ImpDatabase } from '../../../platform/db/open-database';

interface SeedFolder {
  readonly dataDir: string;
  readonly impID: string;
  readonly legacyFolder?: string;
}

export async function seedSessionLogFolder(
  db: Pick<ImpDatabase, 'insertInto'>,
  options: SeedFolder,
): Promise<string> {
  const folder = options.legacyFolder ?? randomBytes(16).toString('hex');

  await db
    .insertInto('session_log_folders')
    .values({
      imp_id: options.impID,
      folder,
      legacy: Number(options.legacyFolder !== undefined),
    })
    .execute();

  return createSessionFolders(options.dataDir).locateFolder(folder);
}

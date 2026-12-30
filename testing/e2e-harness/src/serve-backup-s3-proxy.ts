import { Database } from 'bun:sqlite';
import * as z from 'zod';
import { createBackupS3Proxy } from './create-backup-s3-proxy';

const BackupSuccessRow = z.object({ snapshot_id: z.string() }).nullable();

Bun.serve({
  hostname: '127.0.0.1',
  port: 9000,
  idleTimeout: 0,
  fetch: createBackupS3Proxy({
    upstreamPort: 19_000,
    now: Date.now,
    readCommittedSnapshotID: () => {
      using db = new Database('/var/lib/imp/db/imp.sqlite', { readonly: true, create: false });

      db.run('PRAGMA busy_timeout = 2000');

      const row = BackupSuccessRow.parse(
        db.query('SELECT snapshot_id FROM backup_last_success WHERE id = 1').get(),
      );

      return row?.snapshot_id ?? null;
    },
  }),
});

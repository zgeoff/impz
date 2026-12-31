import { sql } from 'kysely';
import type { ImpDatabase } from '../../platform/db/open-database';

interface AuditRows {
  readonly impID: string;
  readonly count: number;

  // 1 unless given
  readonly firstID?: number;

  // null for sent requests
  readonly reason: 'egress-policy' | null;
}

// Each row's path and host hold its ID, such as `/7` and `h7.test`.
export async function seedBrokerAuditRows(db: ImpDatabase, rows: AuditRows): Promise<void> {
  const firstID = rows.firstID ?? 1;
  const lastID = firstID + rows.count - 1;

  await sql`WITH RECURSIVE n(id) AS
      (SELECT ${firstID} WHERE ${firstID} <= ${lastID}
        UNION ALL SELECT id + 1 FROM n WHERE id < ${lastID})
    INSERT INTO broker_audit (id, imp_id, imp_name, secret_name, at, method, host, path, status,
      request_bytes, response_bytes, duration_ms, reason)
    SELECT id, ${rows.impID}, 'dev', 'gh', id, 'GET', 'h' || id || '.test', '/' || id, 200, 0, 0, 0,
      ${rows.reason}
    FROM n`.execute(db);
}

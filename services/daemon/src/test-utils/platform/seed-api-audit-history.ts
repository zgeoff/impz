import { sql } from 'kysely';
import type { ImpDatabase } from '../../platform/db/open-database';

export async function seedApiAuditHistory(db: ImpDatabase, count: number): Promise<void> {
  await sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${count})
    INSERT INTO api_audit (at, procedure, actor, imp_name, outcome, duration_ms)
    SELECT i, 'imps.stop', 'token', CASE WHEN i = 0 THEN 'oldest' ELSE 'dev' END, 'ok', 1
    FROM n`.execute(db);
}

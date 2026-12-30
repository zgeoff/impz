import type { ImpDatabase } from '../../platform/db/open-database';
import { runSql } from './run-sql';

export async function seedLegacyStagedMove(db: ImpDatabase): Promise<void> {
  await runSql(
    db,
    `INSERT INTO imps(id,name,state,vcpus,memory_mib,slot,ip,created_at,last_active_at,move_state)
     VALUES ('staged','incoming','stopped',1,256,1,'10.66.0.2',1,1,'receiving')`,
  );

  await runSql(
    db,
    `INSERT INTO move_tickets(id,secret_sha256,name,bytes,issued_at,stream_by,imp_id,kind)
     VALUES ('ticket','hash','incoming',1,1,2,'staged','set')`,
  );

  await runSql(db, "INSERT INTO saved_services VALUES ('staged','boot','[]')");

  await runSql(
    db,
    `INSERT INTO unsettled_addresses(imp_id,service,attempt,kind)
     VALUES ('staged','web','attempt','remove')`,
  );
}

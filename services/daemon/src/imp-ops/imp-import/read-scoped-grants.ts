import { listScopedGrants } from '../../platform/db/list-scoped-grants';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ScopedGrant } from '../../platform/secrets/scoped-grant-schema';

// Each grant that has a scope, with the binding of its secret, from one read. A grant whose secret
// is gone or rebound has nothing to restore it against, so it is left out.
export async function readScopedGrants(db: ImpDatabase, impId: string): Promise<ScopedGrant[]> {
  const rows = await listScopedGrants(db, impId);

  return rows.map((row) => ({
    secret: row.secretName,
    filter: row.filter,
    scope: row.scope,
    clientId: row.githubApp.clientId,
    permissions: row.githubApp.permissions ?? null,
    repoPins: row.repoPins,
  }));
}

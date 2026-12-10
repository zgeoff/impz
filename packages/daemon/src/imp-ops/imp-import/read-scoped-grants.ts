import type { Grant } from '@impz/api';
import { readSecret } from '../../platform/db/create-checked-grant';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ScopedGrant } from './scoped-grant-schema';

// Each grant that has a scope, with the binding of its secret. A grant whose secret is gone has
// nothing to restore it against, so it is left out.
export async function readScopedGrants(
  db: ImpDatabase,
  grants: readonly Grant[],
): Promise<ScopedGrant[]> {
  const scoped: ScopedGrant[] = [];

  for (const grant of grants) {
    if (grant.scope === null) {
      continue;
    }

    const secret = await readSecret(db, grant.secret);

    const githubApp = secret?.githubApp;

    if (githubApp !== null && githubApp !== undefined) {
      scoped.push({
        secret: grant.secret,
        filter: grant.filter,
        scope: grant.scope,
        clientId: githubApp.clientId,
        installationId: githubApp.installationId,
        permissions: githubApp.permissions ?? null,
      });
    }
  }

  return scoped;
}

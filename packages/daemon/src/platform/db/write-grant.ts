import type { GrantFilter, GrantScope } from '@impz/api';
import { sql } from 'kysely';
import type { ImpQueries } from './open-database';

interface GrantToWrite {
  // null clears the filter; undefined keeps it
  readonly filter: GrantFilter | null | undefined;

  readonly scope: GrantScope | null;
}

export async function writeGrant(
  db: ImpQueries,
  impId: string,
  secret: Readonly<{ name: string; generation: string }>,
  grant: Readonly<GrantToWrite>,
): Promise<void> {
  const filter = grant.filter;
  const stored = filter === undefined || filter === null ? null : JSON.stringify(filter);
  const storedScope = grant.scope === null ? null : JSON.stringify(grant.scope);

  await db
    .insertInto('grants')
    .values({
      imp_id: impId,
      secret_name: secret.name,
      secret_generation: secret.generation,
      filter: stored,
      scope: storedScope,
    })
    .onConflict((conflict) =>
      conflict.columns(['imp_id', 'secret_name']).doUpdateSet({
        // the repo IDs of a scope belong to that scope and that secret
        repo_pins: sql`CASE WHEN grants.scope IS excluded.scope
          AND grants.secret_generation = excluded.secret_generation
          THEN grants.repo_pins ELSE NULL END`,
        scope: storedScope,
        secret_generation: secret.generation,
        ...(filter !== undefined && { filter: stored }),
      }),
    )
    .execute();
}

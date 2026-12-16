import type { GrantFilter, GrantScope } from '@impz/api';
import { formatRepoPins } from './format-repo-pins';
import { isSameGrantScope } from './is-same-grant-scope';
import type { ImpQueries } from './open-database';
import { parseScope } from './parse-secret-columns';
import type { RepoPin } from './types';

interface GrantToWrite {
  // null clears the filter; undefined keeps it
  readonly filter: GrantFilter | null | undefined;

  readonly scope: GrantScope | null;

  // the repo IDs a copy of a grant brings; a grant written with none starts unpinned
  readonly repoPins?: readonly RepoPin[] | null | undefined;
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
  const storedPins = formatRepoPins(grant.repoPins);

  const existing = await db
    .selectFrom('grants')
    .select(['scope', 'secret_generation'])
    .where('imp_id', '=', impId)
    .where('secret_name', '=', secret.name)
    .executeTakeFirst();

  // the repo IDs of a scope belong to that scope, however its names are ordered, and that secret
  const isPinsKept =
    existing !== undefined &&
    existing.secret_generation === secret.generation &&
    isSameGrantScope(parseScope(existing.scope), grant.scope);

  await db
    .insertInto('grants')
    .values({
      imp_id: impId,
      secret_name: secret.name,
      secret_generation: secret.generation,
      filter: stored,
      scope: storedScope,
      repo_pins: storedPins,
    })
    .onConflict((conflict) =>
      conflict.columns(['imp_id', 'secret_name']).doUpdateSet({
        ...(!isPinsKept && { repo_pins: storedPins }),
        scope: storedScope,
        secret_generation: secret.generation,
        ...(filter !== undefined && { filter: stored }),
      }),
    )
    .execute();
}

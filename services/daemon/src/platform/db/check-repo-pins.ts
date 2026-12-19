import type { GrantScope } from '@impz/api';
import { formatRepoPins } from './format-repo-pins';
import { isSameGrantScope } from './is-same-grant-scope';
import type { ImpDatabase } from './open-database';
import { parseRepoPins } from './parse-repo-pins';
import { parseScope } from './parse-secret-columns';

// a repo as GitHub's answer named it, owner and name, such as octo-org/widgets
export interface SeenRepo {
  readonly fullName: string;
  readonly id: number;
}

export type RepoPinOutcome =
  | { readonly kind: 'pinned' }
  | { readonly kind: 'moved'; readonly fullName: string }

  // the grant was removed, or its secret or scope changed, since the mint began
  | { readonly kind: 'gone' };

export interface PinnedGrant {
  readonly impId: string;
  readonly secretName: string;
  readonly generation: string;
  readonly scope: Readonly<GrantScope>;
}

// The first mint for a grant's scope records each repo's ID by its owner and name, and a later mint
// that answers another ID for them is refused. The grant's row holds the IDs, so a restart keeps them.
export function checkRepoPins(
  db: ImpDatabase,
  grant: Readonly<PinnedGrant>,
  seen: readonly SeenRepo[],
): Promise<RepoPinOutcome> {
  return db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('grants')
      .select(['scope', 'secret_generation', 'repo_pins'])
      .where('imp_id', '=', grant.impId)
      .where('secret_name', '=', grant.secretName)
      .executeTakeFirst();

    if (
      row === undefined ||
      row.secret_generation !== grant.generation ||
      !isSameGrantScope(parseScope(row.scope), grant.scope)
    ) {
      return { kind: 'gone' };
    }

    const pins = new Map(parseRepoPins(row.repo_pins)?.map((pin) => [pin.name, pin.id]));

    const moved = seen.find((repo) => {
      const pinned = pins.get(repo.fullName.toLowerCase());

      return pinned !== undefined && pinned !== repo.id;
    });

    if (moved !== undefined) {
      return { kind: 'moved', fullName: moved.fullName };
    }

    const added = seen.filter((repo) => !pins.has(repo.fullName.toLowerCase()));

    if (added.length > 0) {
      for (const repo of added) {
        pins.set(repo.fullName.toLowerCase(), repo.id);
      }

      await trx
        .updateTable('grants')
        .set({
          repo_pins: formatRepoPins([...pins].map(([name, id]) => ({ name, id }))),
        })
        .where('imp_id', '=', grant.impId)
        .where('secret_name', '=', grant.secretName)
        .execute();
    }

    return { kind: 'pinned' };
  });
}

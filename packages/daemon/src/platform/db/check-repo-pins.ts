import type { GrantScope } from '@impz/api';
import * as z from 'zod';
import { isSameGrantScope } from './is-same-grant-scope';
import type { ImpDatabase } from './open-database';
import { parseScope } from './parse-secret-columns';

export interface SeenRepo {
  readonly name: string;
  readonly id: number;
}

export type RepoPinOutcome =
  | { readonly kind: 'pinned' }
  | { readonly kind: 'moved'; readonly name: string }

  // the grant was removed, or its secret or scope changed, since the mint began
  | { readonly kind: 'gone' };

// GitHub's repo IDs by lowercase name
const PinsSchema = z.record(z.string(), z.number());

export interface PinnedGrant {
  readonly impId: string;
  readonly secretName: string;
  readonly generation: string;
  readonly scope: Readonly<GrantScope>;
}

// The first mint for a grant's scope records each repo's ID, and a later mint that answers another
// ID for a name is refused. The grant's row holds the IDs, so a restart keeps them.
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

    const pins: Record<string, number> =
      row.repo_pins === null ? {} : PinsSchema.parse(JSON.parse(row.repo_pins));

    const moved = seen.find((repo) => {
      const pinned = pins[repo.name.toLowerCase()];

      return pinned !== undefined && pinned !== repo.id;
    });

    if (moved !== undefined) {
      return { kind: 'moved', name: moved.name };
    }

    const added = seen.filter((repo) => pins[repo.name.toLowerCase()] === undefined);

    if (added.length > 0) {
      const addedPins = Object.fromEntries(added.map((repo) => [repo.name.toLowerCase(), repo.id]));

      await trx
        .updateTable('grants')
        .set({ repo_pins: JSON.stringify({ ...pins, ...addedPins }) })
        .where('imp_id', '=', grant.impId)
        .where('secret_name', '=', grant.secretName)
        .execute();
    }

    return { kind: 'pinned' };
  });
}

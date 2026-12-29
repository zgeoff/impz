import type { GrantScope } from '@impz/api';
import { formatRepoPins } from './format-repo-pins';
import { isSameGrantScope } from './is-same-grant-scope';
import type { ImpQueries } from './open-database';
import { parseRepoPins } from './parse-repo-pins';
import { parseScope } from './parse-secret-columns';
import type { RepoPin } from './types';
import type { ImpTransaction } from './with-imp-transaction';

export interface SeenRepo {
  readonly fullName: string;
  readonly id: number;
}

export type RepoPinOutcome =
  | { readonly kind: 'pinned' }
  | { readonly kind: 'moved'; readonly fullName: string }
  | { readonly kind: 'blocked'; readonly message: string }
  | { readonly kind: 'gone' };

export interface PinnedGrant {
  readonly impId: string;
  readonly secretName: string;
  readonly generation: string;
  readonly scope: Readonly<GrantScope>;
}

export async function checkRepoPins(
  trx: ImpQueries,
  grant: Readonly<PinnedGrant>,
  seen: readonly SeenRepo[],
): Promise<RepoPinOutcome | { readonly kind: 'add'; readonly pins: readonly RepoPin[] }> {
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

  if (added.length === 0) {
    return { kind: 'pinned' };
  }

  for (const repo of added) {
    pins.set(repo.fullName.toLowerCase(), repo.id);
  }

  return { kind: 'add', pins: [...pins].map(([name, id]) => ({ name, id })) };
}

export async function writeRepoPins(
  trx: ImpTransaction,
  impId: string,
  secretName: string,
  pins: readonly RepoPin[],
): Promise<void> {
  await trx
    .updateTable('grants')
    .set({ repo_pins: formatRepoPins(pins) })
    .where('imp_id', '=', impId)
    .where('secret_name', '=', secretName)
    .execute();
}

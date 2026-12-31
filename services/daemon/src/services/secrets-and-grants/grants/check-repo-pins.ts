import { toTagged } from '@zgeoff/std';
import { isRefused } from '../../../core/tables/refused';
import type { ImpID } from '../../../core/tables/types';
import type { RepoPin } from '../../../platform/db/types';
import { formatRepoPins } from '../storage/format-repo-pins';
import { parseRepoPins } from '../storage/parse-repo-pins';
import { parseScope } from '../storage/parse-secret-columns';
import type { GrantRow } from '../storage/types';
import type { GrantDeps } from './create-grants';
import { isSameGrantScope } from './is-same-grant-scope';
import type { PinnedGrant, RepoPinOutcome, SeenRepo } from './types';

export async function checkRepoPins(
  deps: Pick<GrantDeps, 'storage' | 'imps'>,
  grant: Readonly<PinnedGrant>,
  seen: readonly SeenRepo[],
): Promise<RepoPinOutcome> {
  const tables = deps.storage.tables;
  const impID = toTagged<ImpID>(grant.impId);

  const outcome = await deps.storage.transact<RepoPinOutcome>(async (trx) => {
    const [row] = await tables
      .select(trx)
      .from('grants')
      .where('impID', '=', impID)
      .where('secret_name', '=', grant.secretName)
      .list();

    if (row === undefined || !isPinnedGrant(row, grant)) {
      return { kind: 'gone' };
    }

    const checked = collectRepoPins(row, seen);

    if (checked.kind !== 'add') {
      return checked;
    }

    const imp = await deps.imps.writeImp(trx, { id: impID, by: 'impd' }, {});

    if (isRefused(imp)) {
      return imp;
    }

    await tables.putFor(trx, imp, 'grants', {
      secret_name: row.secret_name,
      secret_generation: row.secret_generation,
      filter: row.filter,
      scope: row.scope,
      repo_pins: formatRepoPins(checked.pins),
    });

    return { kind: 'pinned' };
  });

  return isRefused(outcome) ? { kind: 'blocked', message: outcome.message } : outcome;
}

function isPinnedGrant(row: Readonly<GrantRow>, grant: Readonly<PinnedGrant>): boolean {
  return (
    row.secret_generation === grant.generation &&
    isSameGrantScope(parseScope(row.scope), grant.scope)
  );
}

type SeenPins =
  | { readonly kind: 'pinned' }
  | { readonly kind: 'moved'; readonly fullName: string }
  | { readonly kind: 'add'; readonly pins: readonly RepoPin[] };

function collectRepoPins(row: Readonly<GrantRow>, seen: readonly SeenRepo[]): SeenPins {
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

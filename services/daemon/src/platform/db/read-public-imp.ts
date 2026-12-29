import { PublicAuthSchema, formatHostLabel } from '@impz/api';
import type { ImpState } from '@impz/api';
import { defineCopyPart } from '../../core/definition/define-copy-part';
import type { CopyPath } from '../../core/definition/define-copy-part';
import type { StoredPublicAuth } from './list-imps';
import type { ImpDatabase } from './open-database';
import { readImpByLabel } from './read-imp-by-label';

export interface PublicImp {
  readonly id: string;
  readonly project: string | null;
  readonly name: string;

  readonly state: ImpState;
  readonly stored: StoredPublicAuth;
}

const exposureCopyPart = defineCopyPart('exposure', {
  twin: 'drop',
  same: 'refuse',
  kept: 'drop',
});

export function pickCopyExposure(path: CopyPath, isPublic: boolean) {
  const value = isPublic ? true : null;
  const choice = exposureCopyPart.pick(path, value);

  return {
    kind: choice.kind,
    left:
      choice.kind === 'drop'
        ? {
            what: exposureCopyPart.name,
            why: path === 'twin' ? 'A fork starts private.' : 'A restored imp starts private.',
          }
        : null,
  };
}

// The public imp served at a host label.
export async function readPublicImp(
  db: ImpDatabase,
  label: string,
): Promise<PublicImp | undefined> {
  const imp = await readImpByLabel(db, label);

  if (imp === undefined) {
    return undefined;
  }

  const row = await db
    .selectFrom('imps')
    .select(['id', 'state', 'exposure', 'public_auth', 'public_user', 'public_hash'])
    .where('id', '=', imp.id)
    .executeTakeFirst();

  const auth = PublicAuthSchema.safeParse(row?.public_auth);

  // a value impd did not write is tailnet-only: closed, never open
  if (row?.exposure !== 'public' || !auth.success) {
    return undefined;
  }

  // token and basic auth without a hash would let anyone in
  if (auth.data !== 'none' && row.public_hash === null) {
    return undefined;
  }

  return {
    id: imp.id,
    project: imp.project,
    name: imp.name,
    state: row.state,
    stored: { auth: auth.data, user: row.public_user, hash: row.public_hash },
  };
}

// The host label of every public imp. An imp whose label another imp shares is left out, because
// the host serves neither.
export async function listPublicImpNames(db: ImpDatabase): Promise<string[]> {
  const rows = await db
    .selectFrom('imps')
    .select(['name', 'project', 'exposure'])
    .orderBy('name')
    .execute();

  const labels = Map.groupBy(rows, (row) => formatHostLabel(row));

  return [...labels]
    .filter(([, holders]) => holders.length === 1 && holders[0]?.exposure === 'public')
    .map(([label]) => label);
}

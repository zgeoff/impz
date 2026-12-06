import { formatImpRef } from '@impz/api';
import { match } from 'ts-pattern';
import { readImpById, readImpByName } from './list-imps';
import type { ImpRecord } from './list-imps';
import type { ImpDatabase } from './open-database';

// The imp a service acts on: the imp with no project that holds a plain name, or an imp the
// caller's reference already resolved to, which the service reads again by its ID, so no later read
// of the reference can move it to another imp.
export type ImpTarget =
  | { readonly kind: 'name'; readonly name: string }
  | {
      readonly kind: 'resolved';
      readonly imp: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>;
    };

export function readImpByTarget(
  db: ImpDatabase,
  target: Readonly<ImpTarget>,
): Promise<ImpRecord | undefined> {
  return match(target)
    .with({ kind: 'name' }, (named) => readImpByName(db, named.name))
    .with({ kind: 'resolved' }, (resolved) => readImpById(db, resolved.imp.id))
    .exhaustive();
}

// The text an error names the target by, as the caller named the imp.
export function formatImpTarget(target: Readonly<ImpTarget>): string {
  return match(target)
    .with({ kind: 'name' }, (named) => named.name)
    .with({ kind: 'resolved' }, (resolved) => formatImpRef(resolved.imp))
    .exhaustive();
}

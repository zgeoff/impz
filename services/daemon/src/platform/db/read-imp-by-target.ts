import { formatImpRef } from '@impz/api';
import { match } from 'ts-pattern';
import type { Principal } from '../caller/types';
import { readImpById, readImpByName } from './list-imps';
import type { ImpRecord } from './list-imps';
import type { ImpDatabase } from './open-database';
import type { LiveCredential } from './types';

// The imp a service acts on: the no-project imp a plain name holds; an imp a reference resolved to,
// read again by its ID so the name can't move it; or a name the caller found no imp for, which no
// later read finds one for, so an imp made under it in between is never acted on.
export type ImpTarget = (
  | { readonly kind: 'name'; readonly name: string }
  | {
      readonly kind: 'resolved';
      readonly imp: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>;
      readonly reference?: string;
    }
  | { readonly kind: 'none'; readonly name: string }
) & {
  readonly caller?: Readonly<Principal>;
  readonly checkHeld?: (live: LiveCredential, imp: ImpRecord) => void;

  // Only for a guest connection. A disconnect drops its wait, never a wake already running.
  readonly signal?: AbortSignal | undefined;
};

export function readImpByTarget(
  db: ImpDatabase,
  target: Readonly<ImpTarget>,
): Promise<ImpRecord | undefined> {
  return match(target)
    .with({ kind: 'name' }, (named) => readImpByName(db, named.name))
    .with({ kind: 'resolved' }, (resolved) => readImpById(db, resolved.imp.id))
    .with({ kind: 'none' }, () => Promise.resolve(undefined))
    .exhaustive();
}

// The text an error names the target by, as the caller named the imp.
export function formatImpTarget(target: Readonly<ImpTarget>): string {
  return match(target)
    .with({ kind: 'name' }, (named) => named.name)
    .with({ kind: 'resolved' }, (resolved) => resolved.reference ?? formatImpRef(resolved.imp))
    .with({ kind: 'none' }, (none) => none.name)
    .exhaustive();
}

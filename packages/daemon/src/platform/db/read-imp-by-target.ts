import { readImpById, readImpByName } from './list-imps';
import type { ImpRecord } from './list-imps';
import type { ImpDatabase } from './open-database';

// The imp a service acts on: a plain name, or the ID of an imp the caller's reference already
// resolved to, which no later read of the reference can move to another imp.
export type ImpTarget = string | { readonly id: string };

export function readImpByTarget(
  db: ImpDatabase,
  target: ImpTarget,
): Promise<ImpRecord | undefined> {
  return typeof target === 'string' ? readImpByName(db, target) : readImpById(db, target.id);
}

export function toImpTargetText(target: ImpTarget): string {
  return typeof target === 'string' ? target : target.id;
}

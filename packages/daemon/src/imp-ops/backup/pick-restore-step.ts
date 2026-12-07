import type { ImpRef } from '@impz/api';
import { match } from 'ts-pattern';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { BackupManifest, ManifestImp } from './backup-manifest';

export type ManifestExcluded = BackupManifest['excluded'][number];

export type CopiedImp = Pick<ImpRecord, 'id' | 'name' | 'project' | 'isBackedUp'>;

// What one snapshot says about the imp a restore names. Every disk entry records its imp's ID and
// project; a manifest from before projects leaves the project out, which reads as none, because no
// imp then had one. An exclusion from before IDs and projects records the name alone.
export interface SnapshotView {
  readonly ref: Readonly<ImpRef>;
  readonly imps: readonly Readonly<Pick<ManifestImp, 'id' | 'name' | 'project'>>[];
  readonly excluded: readonly Readonly<ManifestExcluded>[];

  // the imps in the snapshot's copy of impd's database: none when the snapshot carries no copy, and
  // unread until the restore reads it
  readonly copy: 'none' | 'unread' | readonly Readonly<CopiedImp>[];
}

export type RestoreStep =
  | { readonly kind: 'restore'; readonly id: string }
  | { readonly kind: 'older' }
  | { readonly kind: 'refuse'; readonly excluded: readonly ManifestExcluded[] }
  | { readonly kind: 'read-copy' };

// An imp is held or left out from its creation on, so a snapshot never does both to one imp. Going
// back past an exclusion that may be the imp could restore an older copy of an imp left out.
export function pickRestoreStep(view: Readonly<SnapshotView>): RestoreStep {
  const ref = view.ref;
  const held = view.imps.find((imp) => isNamedBy(ref, imp));

  if (held !== undefined) {
    return { kind: 'restore', id: held.id };
  }

  const known = view.excluded.filter((imp) => imp.id !== null && isNamedBy(ref, imp));

  if (known.length > 0) {
    return { kind: 'refuse', excluded: known };
  }

  // an imp held by a backup was never left out, so an ID never names a name-only exclusion
  const nameOnly =
    ref.kind === 'name'
      ? view.excluded.filter((imp) => imp.id === null && imp.name === ref.name)
      : [];

  const [first] = nameOnly;

  if (ref.kind === 'id' || first === undefined) {
    return { kind: 'older' };
  }

  return match(view.copy)
    .with('none', () => ({ kind: 'refuse', excluded: nameOnly }) as const)
    .with('unread', () => ({ kind: 'read-copy' }) as const)
    .otherwise((copied) => {
      const leftOut = copied.filter((imp) => !imp.isBackedUp && imp.name === ref.name);

      // a copy that holds no left-out imp of the name can't say which imp the exclusion was
      if (leftOut.length === 0) {
        return { kind: 'refuse', excluded: nameOnly } as const;
      }

      const named = leftOut.filter((imp) => imp.project === ref.project);

      return named.length === 0
        ? ({ kind: 'older' } as const)
        : ({
            kind: 'refuse',
            excluded: named.map((imp) => ({
              id: imp.id,
              project: imp.project,
              name: imp.name,
              reason: first.reason,
            })),
          } as const);
    });
}

function isNamedBy(
  ref: Readonly<ImpRef>,
  imp: Readonly<Pick<ManifestImp, 'name' | 'project'> & { id: string | null }>,
): boolean {
  return match(ref)
    .with({ kind: 'id' }, (byID) => imp.id === byID.id)
    .with({ kind: 'name' }, (byName) => imp.name === byName.name && imp.project === byName.project)
    .exhaustive();
}

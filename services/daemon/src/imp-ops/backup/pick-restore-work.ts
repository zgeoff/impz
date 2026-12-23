import { formatImpRef } from '@impz/api';
import { match } from 'ts-pattern';
import type { ImpRecord } from '../../platform/db/list-imps';
import { ImpdError } from '../../platform/errors/impd-error';
import type { ManifestImp } from './backup-manifest';
import { requireRestorableName } from './require-restorable-name';

type PresentImp = Pick<ImpRecord, 'id' | 'name' | 'project' | 'servicePorts' | 'state' | 'error'>;

type BackedUpImp = Pick<ManifestImp, 'id' | 'name' | 'project' | 'servicePorts'>;

export interface FailedImp {
  readonly imp: string;
  readonly reason: string;
}

export interface RestoreWork<Backed extends BackedUpImp> {
  readonly missing: readonly Backed[];

  // the imps that are here already, which the restore leaves as they are
  readonly skipped: readonly string[];
  readonly failed: readonly FailedImp[];
}

// What a restore of every imp does with each one, by the ID that a restored imp keeps. An imp that
// is here may have run since, so the restore never replaces one, whatever state it is in.
export function pickRestoreWork<Backed extends BackedUpImp>(
  backedUp: readonly Backed[],
  present: readonly PresentImp[],
): RestoreWork<Backed> {
  const missing: Backed[] = [];
  const skipped: string[] = [];
  const failed: FailedImp[] = [];

  for (const imp of backedUp) {
    const here = present.find((candidate) => candidate.id === imp.id);
    const reason = here === undefined ? findClash(imp, present) : findFault(here);

    if (reason !== null) {
      failed.push({ imp: formatImpRef(imp), reason });
    } else if (here === undefined) {
      missing.push(imp);
    } else {
      skipped.push(formatImpRef(here));
    }
  }

  return { missing, skipped, failed };
}

function findClash(
  imp: Readonly<BackedUpImp>,
  present: readonly Readonly<PresentImp>[],
): string | null {
  try {
    requireRestorableName(present, imp, imp.name);

    return null;
  } catch (error) {
    if (error instanceof ImpdError && error.code === 'CONFLICT') {
      return error.message;
    }

    throw error;
  }
}

function findFault(here: Readonly<PresentImp>): string | null {
  return match(here.state)
    .with(
      'error',
      () =>
        `imp ${here.id} is here in the error state (${here.error ?? 'no reason recorded'}); start it, or remove it and run the restore again`,
    )
    .with('creating', () => `imp ${here.id} is still being created`)
    .with('running', 'sleeping', 'stopped', () => null)
    .exhaustive();
}

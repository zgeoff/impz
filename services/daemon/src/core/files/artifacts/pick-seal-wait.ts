import type { ArtifactRow } from '../../../platform/db/artifact-row';

const MAX_SEAL_FAILURES = 3;

export type SealWait =
  | { readonly kind: 'done' }
  | { readonly kind: 'waiting' }
  | { readonly kind: 'rejected'; readonly reason: string };

// Whether a wait on these ids is over: every row has a digest, one is gone or removing, one has
// failed too often, or the seal has more to do.
export function pickSealWait(
  ids: readonly string[],
  rows: readonly Pick<ArtifactRow, 'id' | 'state' | 'digest' | 'seal_failures' | 'seal_error'>[],
): SealWait {
  for (const id of ids) {
    const row = rows.find((candidate) => candidate.id === id);

    if (row === undefined) {
      return { kind: 'rejected', reason: `artifact ${id} does not exist` };
    }

    if (row.state === 'removing') {
      return { kind: 'rejected', reason: `artifact ${id} is being removed` };
    }

    if (row.digest === null && row.seal_failures >= MAX_SEAL_FAILURES) {
      return {
        kind: 'rejected',
        reason: `the seal of artifact ${id} failed ${String(row.seal_failures)} times: ${row.seal_error ?? 'no error recorded'}`,
      };
    }
  }

  return rows.every((row) => row.digest !== null) ? { kind: 'done' } : { kind: 'waiting' };
}

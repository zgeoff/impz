import type { ArtifactRow } from '../../../platform/db/artifact-row';

export type SealCandidate = Pick<
  ArtifactRow,
  'id' | 'parent_id' | 'state' | 'seal_deferred' | 'seal_retry_at'
>;

// The ID of the first row to seal, from the rows that have no digest in the order to seal them. A
// row is due when it is `ready`, was asked for, and is out of its backoff. Sealing a row seals every
// unsealed ancestor first, so a row also waits while any of them is not due.
export function pickNextSealId(rows: readonly SealCandidate[], nowMs: number): string | undefined {
  const byId = new Map(rows.map((row) => [row.id, row]));

  const isDue = (row: SealCandidate): boolean =>
    row.seal_deferred === 0 && (row.seal_retry_at === null || row.seal_retry_at <= nowMs);

  const hasBlockedAncestor = (row: SealCandidate): boolean => {
    const seen = new Set<string>([row.id]);

    let parent = row.parent_id === null ? undefined : byId.get(row.parent_id);

    while (parent !== undefined && !seen.has(parent.id)) {
      if (!isDue(parent)) {
        return true;
      }

      seen.add(parent.id);

      parent = parent.parent_id === null ? undefined : byId.get(parent.parent_id);
    }

    return false;
  };

  return rows.find((row) => row.state === 'ready' && isDue(row) && !hasBlockedAncestor(row))?.id;
}

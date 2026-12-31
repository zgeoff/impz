import type { MoveHeader } from '../../features/moves/move-header';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { SetMoveStartParts } from './create-set-move-start';
import { readMoveHeader } from './read-move-header';
import { readSetWarmHeader } from './read-set-warm-header';
import type { SetWarmPlan } from './read-set-warm-plan';
import type { SealedHistory } from './sealed-history-schema';

// The header of a set's move: the imp, the checkpoints its history carries as the seal read them,
// and a sleeping imp's warm part. A set carries no image and nothing of the imp's leases.
export async function readSetMoveHeader(
  deps: Readonly<{ db: ImpDatabase; storage: Pick<StorageBackend, 'resolveImpPaths'> }>,
  parts: SetMoveStartParts,
  imp: Readonly<ImpRecord>,
  progress: Readonly<{
    warm?: SetWarmPlan | undefined;
    needsSystemDrive?: boolean | undefined;
    history?: SealedHistory | undefined;
  }>,
): Promise<MoveHeader> {
  const checkpoints = (progress.history?.checkpoints ?? []).map((checkpoint) => ({
    label: checkpoint.label,
    createdAt: new Date(checkpoint.createdAtMs),
    identity: checkpoint.identity,
    diskBytes: checkpoint.diskBytes,
  }));

  const warm = await readSetWarmHeader(deps, parts, imp, progress);

  return readMoveHeader({ db: deps.db, grants: parts.grants, policies: parts.policies }, imp, {
    isImageIncluded: false,
    streams: null,
    warm: warm?.header ?? null,
    version: warm?.version ?? 1,
    checkpoints,
    leases: undefined,
    isImageOptional: true,
  });
}

import type { MovePlan, WarmHost } from '@impz/api';
import type { LockedImp } from '../../imps/imps/imp-lock';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import { updateImpMove } from '../../platform/db/list-imps';
import { removeMoveSend, writeMoveSend } from '../../platform/db/read-move-send';
import type { MoveMode } from '../../vm/storage/storage-backend';
import { buildPublicError } from './build-public-error';
import { checkWarmMove } from './check-warm-move';
import { countMoveBytes } from './count-move-bytes';
import type { MoveSenderDeps } from './move-sender';
import { requireSleepMemory } from './require-sleep-memory';

export interface PrepareOptions {
  readonly stop: boolean;
  readonly force: boolean;
  readonly targetStorage: 'xfs' | 'zfs';
  readonly target: WarmHost | null;
}

// Marks the imp as sending with its send row, and returns what the move will carry
export async function writeSendPlan(
  deps: MoveSenderDeps,
  imp: LockedImp,
  options: PrepareOptions,
  marks: Readonly<{ isWarm: boolean; isHalted: boolean }>,
): Promise<MovePlan> {
  const isWarm = marks.isWarm;
  const memory = isWarm ? await requireSleepMemory(deps, imp) : null;
  const warm = memory === null ? null : await checkWarmMove(deps, imp, memory.meta, options.target);
  const isZfs = deps.storage.kind === 'zfs' && options.targetStorage === 'zfs';
  const mode: MoveMode = isZfs ? 'zfs' : 'files';

  const bytes = await countMoveBytes(deps, imp, mode, memory);

  await writeMoveSend(deps.db, {
    imp_id: imp.id,
    peer_url: null,
    ticket: null,
    total_bytes: bytes,
    mode,
    warm: isWarm ? 1 : 0,
    halted: marks.isHalted ? 1 : 0,
    receipt: null,
    error: null,
    created_at: deps.now(),
  });

  const marked = await updateImpMove(deps.db, imp.id, 'sending');

  if (marked.publicAuth !== null) {
    await updateImpMove(deps.db, imp.id, null);
    await removeMoveSend(deps.db, imp.id);

    throw buildPublicError(imp.name);
  }

  const checkpoints = await listCheckpoints(deps.db, imp.id);

  return { bytes, checkpoints: checkpoints.length, warm };
}

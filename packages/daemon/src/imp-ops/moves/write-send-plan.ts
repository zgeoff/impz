import type { MovePlan, WarmHost } from '@impz/api';
import type { LockedImp } from '../../imps/imps/imp-lock';
import type { EgressService } from '../../network/egress/egress-service';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import { updateImpMove } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { removeMoveSend, writeMoveSend } from '../../platform/db/read-move-send';
import type { SleepMemory } from '../../vm/sleep/types';
import type { MoveMode, StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpOpsConfig } from '../imp-ops-config';
import { buildPublicError } from './build-public-error';
import { checkWarmMove } from './check-warm-move';
import { countMoveBytes } from './count-move-bytes';
import { requireSleepMemory } from './require-sleep-memory';

export interface PrepareOptions {
  readonly stop: boolean;
  readonly force: boolean;
  readonly targetStorage: 'xfs' | 'zfs';
  readonly target: WarmHost | null;
}

interface SendPlanDeps {
  readonly config: Pick<ImpOpsConfig, 'subnet'>;
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly storage: Pick<
    StorageBackend,
    'kind' | 'openMoveSource' | 'resolveImpPaths' | 'openPart'
  >;
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly egress: Pick<EgressService, 'readPolicy' | 'readAnswers'>;
  readonly readWarmHost: () => WarmHost;
  readonly readTapMac?: (tap: string) => string | null;
  readonly readNetnsTapMac?: (netns: string, tap: string) => Promise<string | null>;
  readonly now: () => number;
}

// Marks the imp as sending with its send row, and returns what the move will carry
export async function writeSendPlan(
  deps: SendPlanDeps,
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

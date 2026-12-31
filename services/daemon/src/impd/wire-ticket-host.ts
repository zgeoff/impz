import type { Config } from '../config';
import type { ArtifactService } from '../core/files/artifacts/types';
import type { Files } from '../core/files/types';
import { buildRefused } from '../core/tables/refused';
import { waitAbortably } from '../platform/process/wait-abortably';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import { applyDeltaStream } from '../vm/storage/apply-delta-stream';
import { DiskDeltaError } from '../vm/storage/disk-delta-error';
import { writeStreamFile } from '../vm/storage/write-stream-file';
import type { PeerDeps, TicketHost } from './assemble-moves';
import { buildArrivalHost } from './build-arrival-host';
import type { ArrivalParts } from './build-arrival-host';
import type { CheckpointCore } from './build-checkpoint-deps';
import { createArrivedMemory } from './create-arrived-memory';
import type { ImpdStorage } from './create-impd-storage';
import type { createMoveClaims } from './create-move-claims';
import type { createMoveFileHolds } from './create-move-file-holds';
import type { ImpdDeps } from './impd-deps';

interface TicketHostParts extends Pick<
  ArrivalParts,
  'checkpoints' | 'grantCopies' | 'grants' | 'imps'
> {
  readonly core: Pick<CheckpointCore, 'imps' | 'transact'>;
  readonly governed: Pick<ArrivalParts, 'creates'> & {
    readonly artifacts: ArtifactService;
    readonly identity: HostIdentity;
  };
  readonly files: Files;
  readonly storage: Pick<ImpdStorage, 'diskUsage' | 'publishingKeys'>;
  readonly movePorts: {
    readonly moveClaims: ReturnType<typeof createMoveClaims>;
    readonly moveFileHolds: ReturnType<typeof createMoveFileHolds>;
  };
  readonly peer: PeerDeps;
  readonly stopping: AbortSignal;
}

// What the tickets of moves use of this host
export function wireTicketHost(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: TicketHostParts,
): TicketHost {
  const buildHolder = parts.movePorts.moveFileHolds.buildTicketHolder;
  const pickWaitMs = deps.moves?.pickWaitMs ?? ((delayMs: number) => delayMs);
  const now = deps.clock.now;

  const memory = createArrivedMemory({
    db: deps.db,
    dataDir: config.dataDir,
    artifacts: parts.governed.artifacts,
    storage: deps.storage,
    publishingKeys: parts.storage.publishingKeys,
    withRoom: parts.files.withRoom,
    buildHolder,
  });

  const imps = buildArrivalHost(config, parts.core, {
    db: deps.db,
    now,
    imps: parts.imps,
    creates: parts.governed.creates,
    checkpoints: parts.checkpoints,
    grants: parts.grants,
    grantCopies: parts.grantCopies,
    memory,
    readIdentity: () => parts.governed.identity,
    onCreated: () => {
      parts.storage.diskUsage.requestRefresh();
    },
  });

  return {
    imps,
    files: parts.files,
    disks: {
      writeBlocks: async (delta, target, diskBytes) => {
        try {
          await applyDeltaStream({ delta, target, diskBytes });
        } catch (error) {
          if (error instanceof DiskDeltaError) {
            return buildRefused('FILES_DIFFER', error.message);
          }

          throw error;
        }

        return null;
      },
      writeFile: writeStreamFile,
    },
    peer: parts.peer,
    buildClaim: parts.movePorts.moveClaims.buildClaim,
    buildToken: parts.movePorts.moveClaims.buildToken,
    buildHolder,
    takesMoves: config.moves.sets,
    stopping: parts.stopping,
    nowMs: now,
    runSoon: (label, work) => {
      deps.background.run(label, work);
    },
    wait: (durationMs, signal) => waitAbortably(pickWaitMs(durationMs), signal),
  };
}

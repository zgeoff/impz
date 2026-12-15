import type { MoveOpenRequest } from '@impz/api';
import type { SetWarmPlan } from './read-set-warm-plan';
import type { SealedHistory } from './sealed-history-schema';
import { toStreamBound } from './to-stream-bound';

interface OpenFacts {
  readonly bytes: number;
  readonly diskBytes: number;
  readonly warm?: SetWarmPlan | undefined;

  // the estimate of the disk's `zfs send` stream, on a host that sends streams
  readonly streamEstimateBytes?: number | undefined;

  // the checkpoints that the set carries as deltas, oldest first
  readonly history?: SealedHistory | undefined;
}

// The open call of a move over a set, which always names the forms of the disk it offers. A host
// that sends streams offers the disk as a stream beside the file, with its bound.
export function buildMoveOpenRequest(
  imp: Readonly<{ name: string; project: string | null }>,
  facts: Readonly<OpenFacts>,
): MoveOpenRequest {
  const warm = facts.warm;
  const history = facts.history;

  return {
    name: imp.name,
    project: imp.project,
    bytes: facts.bytes,
    diskBytes: facts.diskBytes,
    ...(history !== undefined && {
      checkpoints: history.checkpoints.length,
      checkpointBytes: history.checkpointBytes,
      maxCheckpointDiskBytes: Math.max(
        ...history.checkpoints.map((checkpoint) => checkpoint.diskBytes),
      ),
    }),
    ...(facts.streamEstimateBytes === undefined
      ? { formats: ['disk'] }
      : {
          formats: ['disk', 'zfs-stream'],
          streamBytes: toStreamBound(facts.streamEstimateBytes),
        }),
    ...(warm !== undefined && {
      warm: {
        move: warm.move,
        vmstateBytes: warm.vmstateBytes,
        memBytes: warm.memBytes,
        memDataBytes: warm.memDataBytes,
        systemDrive: warm.systemDrive,
      },
    }),
  };
}

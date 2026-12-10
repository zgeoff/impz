import type { CheckpointDetail, Fallback, Imp, MoveStatus, PrincipalId } from '@impz/api';
import type { LastBoot } from './pick-last-boot';

export interface ExplainedCheckpoint {
  readonly id: string;
  readonly label?: string;
  readonly isPinned: boolean;

  // null while the checkpoint seals
  readonly digest: string | null;
}

// The move that holds the imp, from the sender's ticket or the receiver's
export type ExplainedMove =
  | Readonly<{
      kind: 'sending';
      ticketId: string;
      phase: string;
      outcome: 'moved' | 'aborted' | 'pending';
      peer: string | null;
    }>
  | Readonly<{ kind: 'receiving'; ticketId: string; peer: string | null }>;

export interface Explanation {
  readonly name: string;

  // left out for an imp with no project
  readonly project?: string;

  // left out for an imp with no labels
  readonly labels?: Readonly<Record<string, string>>;

  // left out for an imp with no owner
  readonly owner?: PrincipalId;
  readonly state: Imp['state'];
  readonly lastBoot: Omit<LastBoot, 'fallback'>;
  readonly fallback?: Fallback;

  // why a sleeping imp's next wake will be cold
  readonly nextBootReason?: string;

  // newest first; left out when the imp has none
  readonly checkpoints?: readonly ExplainedCheckpoint[];

  // left out for an imp that no move over a set holds
  readonly move?: ExplainedMove;
}

export function buildExplanation(
  imp: Imp,
  lastBoot: LastBoot,
  checkpoints: readonly CheckpointDetail[] = [],
  moveStatus: Readonly<MoveStatus> | undefined = undefined,
): Explanation {
  const move = pickMove(moveStatus);
  const { fallback, ...boot } = lastBoot;

  return {
    name: imp.name,
    ...(imp.project !== undefined && { project: imp.project }),
    ...(imp.labels !== undefined && { labels: imp.labels }),
    ...(imp.owner !== undefined && { owner: imp.owner }),
    state: imp.state,
    lastBoot: boot,
    ...(fallback !== undefined && { fallback }),
    ...(imp.state === 'sleeping' &&
      imp.coldBootReason !== undefined && {
        nextBootReason: imp.coldBootReason,
      }),
    ...(checkpoints.length > 0 && {
      checkpoints: checkpoints.map((checkpoint) => ({
        id: checkpoint.id,
        ...(checkpoint.label !== undefined && { label: checkpoint.label }),
        isPinned: checkpoint.pinned,
        digest: checkpoint.digest,
      })),
    }),
    ...(move !== undefined && { move }),
  };
}

// A receiver's ticket shows while the imp is staged. A sender's shows while the move holds the imp,
// and after it aborts. A `moved` ticket on an imp with no mark belongs to a move that this host has
// finished, and the imp here came back later.
function pickMove(status: Readonly<MoveStatus> | undefined): ExplainedMove | undefined {
  if (status?.state === 'receiving' && status.receive !== undefined && status.receive !== null) {
    return { kind: 'receiving', ticketId: status.receive.ticketId, peer: status.receive.peer };
  }

  const set = status?.set;

  if (
    set !== undefined &&
    set !== null &&
    (status?.state === 'sending' || status?.state === 'moved' || set.outcome === 'aborted')
  ) {
    return {
      kind: 'sending',
      ticketId: set.ticketId,
      phase: set.phase,
      outcome: set.outcome ?? 'pending',
      peer: set.peer ?? null,
    };
  }

  return undefined;
}

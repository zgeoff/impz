import type { CheckpointDetail, Fallback, Imp, PrincipalId } from '@impz/api';
import { buildExplainedMove } from './build-explained-move';
import type { ExplainedMove } from './build-explained-move';
import type { LastBoot } from './pick-last-boot';

export interface ExplainedCheckpoint {
  readonly id: string;
  readonly label?: string;
  readonly isPinned: boolean;

  // null while the checkpoint seals
  readonly digest: string | null;
}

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

  // left out unless a move holds the imp, or its newest move was given up
  readonly move?: ExplainedMove;
}

export function buildExplanation(
  imp: Imp,
  lastBoot: LastBoot,
  checkpoints: readonly CheckpointDetail[] = [],
  ticket: Parameters<typeof buildExplainedMove>[0] | null = null,
): Explanation {
  // The other ended phases are of a move that this host has finished, and the imp here came back
  // later.
  const isShown = ticket !== null && (ticket.isOpen || ticket.phase === 'aborted');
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
    ...(isShown && { move: buildExplainedMove(ticket) }),
  };
}

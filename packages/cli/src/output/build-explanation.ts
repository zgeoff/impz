import type { CheckpointDetail, Fallback, Imp } from '@impz/api';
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
  readonly state: Imp['state'];
  readonly lastBoot: Omit<LastBoot, 'fallback'>;
  readonly fallback?: Fallback;

  // why a sleeping imp's next wake will be cold
  readonly nextBootReason?: string;

  // newest first; left out when the imp has none
  readonly checkpoints?: readonly ExplainedCheckpoint[];
}

export function buildExplanation(
  imp: Imp,
  lastBoot: LastBoot,
  checkpoints: readonly CheckpointDetail[] = [],
): Explanation {
  const { fallback, ...boot } = lastBoot;

  return {
    name: imp.name,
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
  };
}

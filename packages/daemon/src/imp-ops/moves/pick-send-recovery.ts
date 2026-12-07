import type { MoveState } from '@impz/api';
import { match } from 'ts-pattern';
import type { MoveSendStep } from '../../platform/db/move-send-steps';

export type SendRecovery = 'unmark' | 'wait' | 'abort' | 'commit' | 'none';

// What a restart does with an imp that a send left behind, by its move state and last step
export function pickSendRecovery(
  moveState: MoveState | null,
  step: MoveSendStep | undefined,
): SendRecovery {
  if (moveState === 'sending') {
    return match(step)
      .with(undefined, () => 'unmark' as const)
      .with('prepared', () => 'wait' as const)
      .with('streaming', () => 'abort' as const)
      .with('sent', () => 'commit' as const)
      .exhaustive();
  }

  return moveState === 'moved' && step === 'sent' ? 'commit' : 'none';
}

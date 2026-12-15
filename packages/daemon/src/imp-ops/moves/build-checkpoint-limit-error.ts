import { ImpdError } from '../../platform/errors/impd-error';

export function buildCheckpointLimitError(
  count: number,
  maxCheckpoints: number,
): ImpdError<'PRECONDITION_FAILED'> {
  return new ImpdError('PRECONDITION_FAILED', {
    message: `the imp has ${String(count)} checkpoints, and a move carries at most ${String(maxCheckpoints)}: delete some first`,
  });
}

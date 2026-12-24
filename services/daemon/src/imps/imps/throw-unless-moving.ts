import { isMovingError } from '../../platform/errors/build-not-found-error';

// for work over every imp, which leaves an imp that moves between hosts alone
export function throwUnlessMoving(error: unknown): void {
  if (!isMovingError(error)) {
    throw error;
  }
}

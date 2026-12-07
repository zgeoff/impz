import { ImpdError } from '../../platform/errors/impd-error';

export function buildPublicError(name: string): ImpdError {
  return new ImpdError('PRECONDITION_FAILED', {
    message: `${name} is public: run impz unexpose ${name} first, and impz expose on the target after the move`,
  });
}

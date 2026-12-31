import { ImpdError } from '../../platform/errors/impd-error';

export function buildCredentialGoneError() {
  return new ImpdError('UNAUTHORIZED', {
    message: 'the token behind this call was removed',
  });
}

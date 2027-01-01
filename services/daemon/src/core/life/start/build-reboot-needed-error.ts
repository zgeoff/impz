import { ImpdError } from '../../../platform/errors/impd-error';

export function buildRebootNeededError(name: string): ImpdError {
  return new ImpdError('PRECONDITION_FAILED', {
    message: `the host needs a reboot: a kernel oops holds the disk of ${name}; reboot the host, then start it`,
  });
}

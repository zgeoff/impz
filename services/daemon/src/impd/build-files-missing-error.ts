import { ImpdError } from '../platform/errors/impd-error';

// The host lost the files of an image, so the call fails and is no refusal.
export function buildFilesMissingError(message: string): ImpdError {
  return new ImpdError('FILES_MISSING', { message });
}

import { ImpdError } from '../platform/errors/impd-error';
import { ImageError } from '../services/images/image-error';

// A refusal of the images service as the error that the API and the older code of impd read. Any
// other error stays as it is.
export function toImageFailure(error: unknown): unknown {
  return error instanceof ImageError
    ? new ImpdError(error.code, { message: error.message, data: error.data, cause: error })
    : error;
}

import { ImpdError } from '../../platform/errors/impd-error';

type MoveRequestCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'TOO_MANY_REQUESTS'
  | 'CONFLICT'
  | 'GONE'
  | 'PAYLOAD_TOO_LARGE'
  | 'PRECONDITION_FAILED'
  | 'DISK_FULL';

export class MoveRequestError extends ImpdError<MoveRequestCode> {
  override name = 'MoveRequestError';

  // `cause` holds the detail that the answer must not carry, for the log and the audit
  constructor(code: MoveRequestCode, message: string, cause?: unknown, data?: unknown) {
    super(code, { message, cause, data });
  }
}

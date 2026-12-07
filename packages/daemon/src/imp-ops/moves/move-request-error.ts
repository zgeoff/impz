import { ImpdError } from '../../platform/errors/impd-error';

type MoveRequestCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'CONFLICT'
  | 'GONE'
  | 'PAYLOAD_TOO_LARGE';

export class MoveRequestError extends ImpdError<MoveRequestCode> {
  override name = 'MoveRequestError';

  constructor(code: MoveRequestCode, message: string) {
    super(code, { message });
  }
}

import { ImpdError } from '../../platform/errors/impd-error';

// a request that ran out of time while other imps went to sleep for it, which a retry may pass
export class MakingRoomError extends ImpdError<'SERVICE_UNAVAILABLE'> {
  override name = 'MakingRoomError';

  constructor(impName: string) {
    super('SERVICE_UNAVAILABLE', {
      message: `the host is still making room for ${impName}; try again`,
    });
  }
}

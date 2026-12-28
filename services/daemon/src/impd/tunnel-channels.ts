import { ImpdError } from '../platform/errors/impd-error';
import { createCountedLimit } from '../platform/process/counted-limit';
import { buildGuestFailure } from '../vm/guest-channels/build-guest-failure';
import { createAckSender } from '../vm/guest-channels/create-ack-sender';
import { createAckWindow } from '../vm/guest-channels/create-ack-window';
import { MAX_RELAYS_PER_FORWARD, runGuestListener } from '../vm/guest-channels/run-guest-listener';
import { stopGuestClient } from '../vm/guest-channels/stop-guest-client';

export const tunnelChannels = {
  createAckSender,
  createAckWindow,
  createCountedLimit,
  buildGuestFailure,
  runGuestListener,
  stopGuestClient,
  maxRelays: MAX_RELAYS_PER_FORWARD,
  buildError: (code: string, message: string) => new ImpdError(code, { message }),
};

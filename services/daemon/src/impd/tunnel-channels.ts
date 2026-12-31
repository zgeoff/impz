import { createCountedLimit } from '../platform/process/counted-limit';
import { createAckSender } from '../vm/guest-channels/create-ack-sender';
import { createAckWindow } from '../vm/guest-channels/create-ack-window';
import { MAX_RELAYS_PER_FORWARD, runGuestListener } from '../vm/guest-channels/run-guest-listener';

export const tunnelChannels = {
  createAckSender,
  createAckWindow,
  createCountedLimit,
  runGuestListener,
  maxRelays: MAX_RELAYS_PER_FORWARD,
};

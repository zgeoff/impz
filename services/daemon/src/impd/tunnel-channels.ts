import { MAX_RELAYS_PER_FORWARD, runGuestListener } from '../core/uses/run-guest-listener';
import { createCountedLimit } from '../platform/process/counted-limit';
import { createAckSender } from '../platform/process/create-ack-sender';
import { createAckWindow } from '../platform/process/create-ack-window';

export const tunnelChannels = {
  createAckSender,
  createAckWindow,
  createCountedLimit,
  runGuestListener,
  maxRelays: MAX_RELAYS_PER_FORWARD,
};

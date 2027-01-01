import { createCountedLimit } from '@impz/shared/limits/counted-limit';
import { MAX_RELAYS_PER_FORWARD, runGuestListener } from '../core/uses/run-guest-listener';
import { createAckSender } from '../platform/process/create-ack-sender';
import { createAckWindow } from '../platform/process/create-ack-window';

export const tunnelChannels = {
  createAckSender,
  createAckWindow,
  createCountedLimit,
  runGuestListener,
  maxRelays: MAX_RELAYS_PER_FORWARD,
};

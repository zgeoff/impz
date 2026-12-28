import { ImpdError } from '../../platform/errors/impd-error';
import { createCountedLimit } from '../../platform/process/counted-limit';
import { buildGuestFailure } from './build-guest-failure';
import { createAckSender } from './create-ack-sender';
import { createAckWindow } from './create-ack-window';
import { MAX_RELAYS_PER_FORWARD, runGuestListener } from './run-guest-listener';
import { stopGuestClient } from './stop-guest-client';
import { createTunnelChannels } from './tunnel-channels';

export const tunnelTools = createTunnelChannels({
  createAckSender,
  createAckWindow,
  createCountedLimit,
  buildGuestFailure,
  runGuestListener,
  stopGuestClient,
  maxRelays: MAX_RELAYS_PER_FORWARD,
  buildError: (code, message) => new ImpdError(code, { message }),
});

export const createReverseForwards = tunnelTools.createReverseForwards;
export const createTunnelLimits = tunnelTools.createTunnelLimits;
export const createTunnelSession = tunnelTools.createTunnelSession;

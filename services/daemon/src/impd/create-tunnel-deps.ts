import { toRefused } from '../core/fits/to-refused';
import { buildGuestCalls } from './build-guest-calls';
import { createClientAccess } from './create-client-access';
import type { ClientCore, ClientParts } from './create-client-access';
import type { TunnelDeps } from './create-guest-parts';
import { makeGuestOpener } from './make-guest-opener';
import { tunnelChannels } from './tunnel-channels';
import type { GuestRuntime } from './types';

export function createTunnelDeps(
  core: ClientCore,
  parts: ClientParts,
  runtime: GuestRuntime,
): TunnelDeps {
  return {
    ...createClientAccess(core, parts),
    openGuest: makeGuestOpener({
      openGuest: runtime.openGuest,
      now: parts.now,
      toRefusal: toRefused,
    }),
    guest: buildGuestCalls(runtime.findPaths),
    channels: tunnelChannels,
  };
}

import { toRefused } from '../core/fits/to-refused';
import { withRefusal } from '../core/fits/with-refusal';
import type { OpenGuest } from '../core/uses/types';
import type { AgentFeature } from '../vm/agent-client/build-agent-outdated-error';
import { openDialStream } from '../vm/agent-client/dial-stream';
import { openAccept, openListener } from '../vm/agent-client/open-listener';
import { requireFeature } from '../vm/sleep/require-feature';
import { createClientAccess } from './create-client-access';
import type { ClientCore, ClientParts } from './create-client-access';
import type { TunnelDeps } from './create-parts';
import { makeGuestOpener } from './make-guest-opener';
import { toAgentRefusal } from './to-agent-refusal';
import { tunnelChannels } from './tunnel-channels';
import type { GuestRuntime } from './types';

export function createTunnelDeps(
  core: ClientCore,
  parts: ClientParts,
  runtime: GuestRuntime,
): TunnelDeps {
  const askGuest = <T>(
    guest: OpenGuest,
    feature: AgentFeature,
    ask: (dial: OpenGuest['dial']) => Promise<T>,
  ) =>
    withRefusal(async () => {
      requireFeature(runtime.findPaths(guest.id), feature);

      const answer = await ask(guest.dial);

      return answer;
    }, toAgentRefusal);

  return {
    ...createClientAccess(core, parts),
    openGuest: makeGuestOpener({ runtime, now: parts.now, toRefusal: toRefused }),
    guest: {
      dial: (guest, target) => askGuest(guest, 'ssh', (dial) => openDialStream(dial, target)),
      listen: (guest, spec) =>
        askGuest(guest, 'reverse-forward', (dial) => openListener(dial, spec)),
      accept: (guest, listener, connection) =>
        askGuest(guest, 'reverse-forward', (dial) => openAccept(dial, listener, connection)),
    },
    channels: tunnelChannels,
  };
}

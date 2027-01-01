import { withRefusal } from '../core/fits/with-refusal';
import type { OpenGuest } from '../core/uses/types';
import type { ProgramRuntime } from '../services/programs/types';
import type { AgentFeature } from '../vm/agent-client/build-agent-outdated-error';
import { openDialStream } from '../vm/agent-client/dial-stream';
import type { DialTarget } from '../vm/agent-client/dial-stream';
import { openAccept, openListener } from '../vm/agent-client/open-listener';
import type { ListenSpec } from '../vm/agent-client/open-listener';
import { requireFeature } from '../vm/sleep/require-feature';
import { toAgentRefusal } from './to-agent-refusal';

// What a tunnel and a login ask of the agent of a guest that is open. An older agent that can't do
// it is refused before anything is sent.
export function buildGuestCalls(findPaths: ProgramRuntime['findPaths']) {
  const askGuest = <T>(
    guest: OpenGuest,
    feature: AgentFeature,
    ask: (dial: OpenGuest['dial']) => Promise<T>,
  ) =>
    withRefusal(async () => {
      requireFeature(findPaths(guest.id), feature);

      const answer = await ask(guest.dial);

      return answer;
    }, toAgentRefusal);

  return {
    dial: (guest: OpenGuest, target: DialTarget) => {
      // An older agent dials a unix socket as root, past the socket's mode.
      const feature = target.network === 'unix' ? 'unix-dial-as-user' : 'ssh';

      return askGuest(guest, feature, (dial) => openDialStream(dial, target));
    },
    listen: (guest: OpenGuest, spec: ListenSpec) => {
      const feature = spec.network === 'ssh-agent' ? 'agent-forwarding' : 'reverse-forward';

      return askGuest(guest, feature, (dial) => openListener(dial, spec));
    },

    // the guest that gave the listener can hand over its clients too
    accept: (guest: OpenGuest, listener: string, connection: number) =>
      withRefusal(() => openAccept(guest.dial, listener, connection), toAgentRefusal),
  };
}

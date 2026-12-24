import { formatImpRef } from '@impz/api';
import type { BackgroundWork } from '@zgeoff/std';
import { ignoreRejection } from '@zgeoff/std';
import type { Connection, ServerChannel } from 'ssh2';
import type { Principal } from '../../platform/principal/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { DialStream } from '../../vm/agent-client/dial-stream';
import type { GuestListener } from '../../vm/agent-client/open-listener';
import { formatGuestFailure } from '../../vm/guest-channels/format-guest-failure';
import { runGuestListener } from '../../vm/guest-channels/run-guest-listener';
import { buildSshTarget } from './build-ssh-target';
import { runChannelRelay } from './run-channel-relay';
import type { SshConnectionBackend, SshImp } from './ssh-connection-context';

/* @internal */
export const MAX_AGENT_CHANNELS = 16;

export interface AgentForwarding {
  readonly enable: () => void;
  readonly readSocket: () => Promise<string | null>;
  readonly stop: () => void;
}

interface AgentForwardingDeps {
  readonly client: Connection;
  readonly imp: SshImp;

  // the principal that logged in, whose credential each open of the imp checks is still live
  readonly caller?: Readonly<Principal> | undefined;
  readonly backend: Pick<
    SshConnectionBackend,
    'requireAccess' | 'requireRunning' | 'openListener' | 'openAccept' | 'refuseGuestClient'
  >;
  readonly background: Pick<BackgroundWork, 'run'>;
}

async function stopListenerWhenOpen(listening: Promise<GuestListener>): Promise<void> {
  try {
    const listener = await listening;

    listener.close();
  } catch {}
}

export function createAgentForwarding(deps: AgentForwardingDeps): AgentForwarding {
  const state: {
    listening: Promise<GuestListener> | null;
    generation: number;
    vmId: string | null;
    channels: number;
    enabled: boolean;
    stopped: boolean;
  } = {
    listening: null,
    generation: 0,
    vmId: null,
    channels: 0,
    enabled: false,
    stopped: false,
  };

  const stopListener = (): void => {
    const listening = state.listening;

    state.listening = null;
    state.generation += 1;

    if (listening !== null) {
      ignoreRejection(
        stopListenerWhenOpen(listening),
        'readSocket awaits the same listener, and gets its failure',
      );
    }
  };

  const writeLog = (message: string): void => {
    getImpdLogger('ssh')
      .with({ imp: formatImpRef(deps.imp) })
      .info('agent forwarding: {message}', { message });
  };

  const openClientChannel = (): Promise<ServerChannel> =>
    new Promise((resolve, reject) => {
      deps.client.openssh_authAgent((failure, channel) => {
        if (failure === undefined) {
          resolve(channel);
        } else {
          reject(failure);
        }
      });
    });

  // A client with no agent refuses the channel, and closing the guest client at once makes
  // `ssh-add` fail fast instead of hanging.
  const sendToClientAgent = async (listener: GuestListener, id: number): Promise<void> => {
    let channel: ServerChannel;

    try {
      await deps.backend.requireAccess();

      channel = await openClientChannel();
    } catch (error) {
      writeLog(`no agent channel to the client: ${formatGuestFailure(error)}`);

      await deps.backend.refuseGuestClient(listener.id, id);

      return;
    }

    let relay: DialStream;

    try {
      relay = await deps.backend.openAccept(
        buildSshTarget(deps.imp, deps.caller),
        listener.id,
        id,
        'ssh',
      );
    } catch (error) {
      channel.destroy();

      writeLog(formatGuestFailure(error));

      await deps.backend.refuseGuestClient(listener.id, id);

      return;
    }

    try {
      await runChannelRelay(channel, relay);
    } catch (error) {
      channel.destroy();

      writeLog(formatGuestFailure(error));
    }
  };

  const handleConnection = async (listener: GuestListener, id: number): Promise<void> => {
    state.channels += 1;

    try {
      await sendToClientAgent(listener, id);
    } finally {
      state.channels -= 1;
    }
  };

  const runListener = async (listener: GuestListener, generation: number): Promise<void> => {
    try {
      await runGuestListener(listener, {
        deliver: (id) => handleConnection(listener, id),
        refuse: (id) => deps.backend.refuseGuestClient(listener.id, id),
        isFull: () => state.channels >= MAX_AGENT_CHANNELS,
      });
    } catch (error) {
      writeLog(`the guest socket ended: ${formatGuestFailure(error)}`);
    } finally {
      listener.close();

      if (state.generation === generation) {
        state.listening = null;
      }
    }
  };

  const openListener = async (generation: number): Promise<GuestListener> => {
    let listener: GuestListener;

    try {
      listener = await deps.backend.openListener(
        deps.imp.name,
        { network: 'ssh-agent' },
        'ssh',
        buildSshTarget(deps.imp, deps.caller),
      );
    } catch (error) {
      if (state.generation === generation) {
        state.listening = null;
      }

      throw error;
    }

    if (state.stopped) {
      listener.close();
      throw new Error('the SSH connection closed');
    }

    deps.background.run('relay the agent connections of a guest', () =>
      runListener(listener, generation),
    );

    return listener;
  };

  return {
    enable: () => {
      state.enabled = true;
    },
    readSocket: async () => {
      if (!state.enabled) {
        return null;
      }

      // impd may learn that a forced sleep reset the listener's agent connection only after the
      // next session asks, so a new VM restarts the listener.
      const running = await deps.backend.requireRunning(buildSshTarget(deps.imp, deps.caller));

      if (state.listening !== null && state.vmId !== running.imp.vmId) {
        stopListener();
      }

      if (state.listening === null) {
        state.generation += 1;
        state.vmId = running.imp.vmId;
        state.listening = openListener(state.generation);
      }

      const listener = await state.listening;

      return listener.path ?? null;
    },
    stop: () => {
      state.stopped = true;

      stopListener();
    },
  };
}

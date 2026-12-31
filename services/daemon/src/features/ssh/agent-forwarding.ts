import type { Connection, ServerChannel } from 'ssh2';
import { isOpenFailure } from './create-login-calls';
import { openCheckedChannel } from './open-checked-channel';
import { runChannelRelay } from './run-channel-relay';
import type { ConnectionContext, GuestClient, GuestListener, OpenFailure } from './types';

/* @internal */
export const MAX_AGENT_CHANNELS = 16;

export interface AgentForwarding {
  readonly enable: () => void;
  readonly readSocket: () => Promise<string | OpenFailure | null>;
  readonly stop: () => void;
}

type Listening = Promise<GuestListener | OpenFailure>;

export function createAgentForwarding(
  client: Pick<Connection, 'openssh_authAgent'>,
  deps: ConnectionContext,
): AgentForwarding {
  const calls = deps.calls;
  const formatFailure = deps.channels.formatFailure;

  const state: {
    listening: Listening | null;
    generation: number;
    vmID: string | null;
    channels: number;
    enabled: boolean;
    stopped: boolean;
  } = {
    listening: null,
    generation: 0,
    vmID: null,
    channels: 0,
    enabled: false,
    stopped: false,
  };

  const stopListener = (): void => {
    const listening = state.listening;

    state.listening = null;
    state.generation += 1;

    if (listening !== null) {
      deps.background.run('close the agent socket of a guest', () =>
        stopListenerWhenOpen(listening),
      );
    }
  };

  const writeLog = (message: string): void => {
    deps.log.info('agent forwarding: {message}', { imp: calls.name, message });
  };

  const openClientChannel = (): Promise<ServerChannel> =>
    new Promise((resolve, reject) => {
      client.openssh_authAgent((failure, channel) => {
        if (failure === undefined) {
          resolve(channel);
        } else {
          reject(failure);
        }
      });
    });

  // A client with no agent refuses the channel, and closing the guest client at once makes
  // `ssh-add` fail fast instead of hanging.
  const sendToClientAgent = async (guestClient: GuestClient): Promise<void> => {
    const channel = await openCheckedChannel(calls, openClientChannel, formatFailure);

    if (isOpenFailure(channel)) {
      writeLog(`no agent channel to the client: ${channel.reason}`);

      await calls.closeGuestClient(guestClient);

      return;
    }

    const relay = await calls.openAccept(guestClient);

    if (isOpenFailure(relay)) {
      channel.destroy();

      writeLog(relay.reason);

      await calls.closeGuestClient(guestClient);

      return;
    }

    try {
      await runChannelRelay(channel, relay);
    } catch (error) {
      channel.destroy();

      writeLog(formatFailure(error));
    }
  };

  const handleConnection = async (guestClient: GuestClient): Promise<void> => {
    state.channels += 1;

    try {
      await sendToClientAgent(guestClient);
    } finally {
      state.channels -= 1;
    }
  };

  const runListener = async (listener: GuestListener, generation: number): Promise<void> => {
    try {
      await deps.channels.runGuestListener(listener, {
        deliver: (id) => handleConnection({ listenerID: listener.id, id }),
        refuse: (id) => calls.closeGuestClient({ listenerID: listener.id, id }),
        isFull: () => state.channels >= MAX_AGENT_CHANNELS,
      });
    } catch (error) {
      writeLog(`the guest socket ended: ${formatFailure(error)}`);
    } finally {
      listener.close();

      if (state.generation === generation) {
        state.listening = null;
      }
    }
  };

  const openListener = async (generation: number): Listening => {
    const listener = await calls.openListener({ network: 'ssh-agent' });

    if (isOpenFailure(listener)) {
      if (state.generation === generation) {
        state.listening = null;
      }

      return listener;
    }

    if (state.stopped) {
      listener.close();

      return {
        kind: 'failed',
        code: 'INTERNAL_SERVER_ERROR',
        reason: 'the SSH connection closed',
      };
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
      const guest = await calls.readVM();

      if (isOpenFailure(guest)) {
        return guest;
      }

      if (state.listening !== null && state.vmID !== guest.vmID) {
        stopListener();
      }

      if (state.listening === null) {
        state.generation += 1;
        state.vmID = guest.vmID;
        state.listening = openListener(state.generation);
      }

      const listener = await state.listening;

      return isOpenFailure(listener) ? listener : listener.path;
    },
    stop: () => {
      state.stopped = true;

      stopListener();
    },
  };
}

async function stopListenerWhenOpen(listening: Listening): Promise<void> {
  const listener = await listening;

  if (!isOpenFailure(listener)) {
    listener.close();
  }
}

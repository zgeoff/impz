import {
  TUNNEL_CLOSE_LOST,
  TUNNEL_CLOSE_NORMAL,
  TUNNEL_CLOSE_PROTOCOL,
  TUNNEL_MAX_FRAME_BYTES,
  TUNNEL_WINDOW_BYTES,
  TunnelClientMessageSchema,
} from '@impz/api';
import type { TunnelClientMessage, TunnelServerMessage } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { ReverseForwards } from './reverse-forwards';
import type { TunnelChannels } from './tunnel-channels';
import type {
  TunnelStream as DialStream,
  TunnelDialTarget as DialTarget,
  TunnelListener as GuestListener,
  TunnelListenSpec as ListenSpec,
  TunnelBackend,
} from './types';

const MAX_TUNNELS_PER_IMP = 256;
const MAX_PENDING_BYTES = TUNNEL_WINDOW_BYTES + TUNNEL_MAX_FRAME_BYTES;

export interface TunnelPeer {
  readonly sendText: (text: string) => void;
  readonly sendBinary: (data: Uint8Array) => void | Promise<void>;
  readonly close: (code: number, reason: string) => void;
}

export interface TunnelSession {
  readonly handleMessage: (message: unknown) => void;
  readonly handleClose: () => void;
}

type TunnelListen = Extract<TunnelClientMessage, { type: 'listen' }>;

type TunnelStart = Extract<TunnelClientMessage, { type: 'open' | 'listen' | 'accept' }>;

export interface TunnelLimits {
  readonly max: number;
  readonly tryOpen: (impId: string) => (() => void) | null;
}

export function createTunnelLimits(
  channels: TunnelChannels,
  max = MAX_TUNNELS_PER_IMP,
): TunnelLimits {
  const counts = channels.createCountedLimit(max);

  return { max, tryOpen: counts.tryClaim };
}

function buildErrorMessage(channels: TunnelChannels, error: unknown): TunnelServerMessage {
  const failure = channels.buildGuestFailure(error);

  return {
    type: 'error',
    ...(failure.code !== undefined && { code: failure.code }),
    message: failure.message,
  };
}

interface Reservations {
  readonly limits: TunnelLimits;
  readonly forwards: ReverseForwards;
}

export function createTunnelSession(
  channels: TunnelChannels,
  peer: TunnelPeer,
  backend: TunnelBackend,
  reservations: Reservations,
): TunnelSession {
  const limits = reservations.limits;
  const forwards = reservations.forwards;

  const state: {
    phase: 'waiting' | 'opening' | 'open' | 'listening' | 'closed';
    stream: DialStream | null;
    listener: GuestListener | null;
    release: () => void;
    guestEof: boolean;
    peerEof: boolean;
  } = {
    phase: 'waiting',
    stream: null,
    listener: null,
    release: () => {},
    guestEof: false,
    peerEof: false,
  };

  const send = (message: TunnelServerMessage): void => {
    peer.sendText(JSON.stringify(message));
  };

  const isOpen = (): boolean => state.phase === 'open';
  const outputWindow = channels.createAckWindow(TUNNEL_WINDOW_BYTES, isOpen);

  const peerAcks = channels.createAckSender(isOpen, (bytes) => {
    send({ type: 'ack', bytes });
  });

  const stopTunnel = (code: number, reason: string): void => {
    if (state.phase === 'closed') {
      return;
    }

    state.phase = 'closed';
    state.stream?.close();
    state.listener?.close();
    state.release();
    outputWindow.stop();
    peer.close(code, reason);
  };

  const stopWithError = (error: unknown): void => {
    if (state.phase === 'closed') {
      return;
    }

    send(buildErrorMessage(channels, error));
    stopTunnel(TUNNEL_CLOSE_NORMAL, 'tunnel failed');
  };

  const sendGuestOutput = async (stream: DialStream): Promise<void> => {
    for await (const event of stream.events()) {
      if (event.type === 'eof') {
        state.guestEof = true;

        send({ type: 'eof' });
        continue;
      }

      await outputWindow.waitForRoom();

      if (state.phase !== 'open') {
        return;
      }

      // A peer may acknowledge this frame while the socket waits for its buffer to drain.
      outputWindow.countSent(event.data.byteLength);

      await peer.sendBinary(event.data);
    }

    // The agent ends a relay once both sides have sent eof, so any other end is a lost connection.
    const complete = state.guestEof && state.peerEof;
    const code = complete ? TUNNEL_CLOSE_NORMAL : TUNNEL_CLOSE_LOST;
    const reason = complete ? 'done' : 'lost';

    stopTunnel(code, reason);
  };

  const runTunnel = async (stream: DialStream): Promise<void> => {
    try {
      await sendGuestOutput(stream);
    } catch {
      stopTunnel(TUNNEL_CLOSE_LOST, 'lost');
    }
  };

  const readOpeningImp = async (
    name: string,
    reserve: (impId: string) => () => void,
    procedure?: string,
  ): Promise<string | null> => {
    state.phase = 'opening';

    try {
      const impId = await backend.readImpId(name);

      if (state.phase !== 'opening') {
        throw new Error('The client left before the imp lookup finished.');
      }

      state.release = reserve(impId);

      return impId;
    } catch (error) {
      // The guest open records its own outcome. This rejection came before that call.
      if (procedure !== undefined) {
        backend.recordRefusal(procedure, name, error);
      }

      stopWithError(error);

      return null;
    }
  };

  const buildLimitError = (name: string): Error =>
    channels.buildError(
      'TUNNEL_LIMIT',
      `${name} has ${String(limits.max)} ${limits.max === 1 ? 'tunnel' : 'tunnels'} open already`,
    );

  const openTunnel = async (
    name: string,
    reserve: (impId: string) => () => void,
    open: (impId: string) => Promise<DialStream>,
    procedure?: string,
  ): Promise<void> => {
    const impId = await readOpeningImp(name, reserve, procedure);

    if (impId === null) {
      return;
    }

    let stream: DialStream;

    try {
      stream = await open(impId);
    } catch (error) {
      stopWithError(error);

      return;
    }

    if (state.phase !== 'opening') {
      stream.close();

      return;
    }

    state.stream = stream;
    state.phase = 'open';

    send({ type: 'opened' });
    ignoreRejection(runTunnel(stream), 'a failure closes the tunnel as lost');
  };

  const allocateTunnel = (name: string, impId: string): (() => void) => {
    const release = limits.tryOpen(impId);

    if (release === null) {
      throw buildLimitError(name);
    }

    return release;
  };

  const allocateRelay = (name: string, listener: string, impId: string): (() => void) => {
    const relay = forwards.tryAccept(listener, impId, backend.owner);

    if ('refused' in relay) {
      throw relay.refused === 'full'
        ? channels.buildError(
            'TUNNEL_LIMIT',
            `the reverse forward has its most relays open already`,
          )
        : channels.buildError('NOT_FOUND', `no reverse forward ${listener} of yours on ${name}`);
    }

    try {
      const release = allocateTunnel(name, impId);

      return () => {
        release();

        relay.release();
      };
    } catch (error) {
      relay.release();
      throw error;
    }
  };

  const runForward = async (impId: string, listener: GuestListener): Promise<void> => {
    try {
      await channels.runGuestListener(listener, {
        deliver: (id) => {
          send({ type: 'connection', id });

          return Promise.resolve();
        },
        refuse: (id) => channels.stopGuestClient(() => backend.openAccept(impId, listener.id, id)),
        isFull: () => forwards.isFull(listener.id),
      });
    } catch {}

    stopTunnel(TUNNEL_CLOSE_LOST, 'lost');
  };

  const openForward = async (control: TunnelListen): Promise<void> => {
    const where = control.network === 'tcp' ? String(control.port ?? 0) : (control.path ?? 'auto');
    const owner = backend.owner;

    const impId = await readOpeningImp(
      control.name,
      (id) => {
        if (owner === null) {
          throw channels.buildError(
            'FORBIDDEN',
            'A tagged tailnet node needs a stable ID to open a reverse forward.',
          );
        }

        return allocateTunnel(control.name, id);
      },
      `reverse:${where}`,
    );

    if (impId === null || owner === null) {
      return;
    }

    const spec: ListenSpec =
      control.network === 'tcp'
        ? { network: 'tcp', port: control.port ?? 0 }
        : { network: 'unix', path: control.path ?? null };

    let listener: GuestListener;

    try {
      listener = await backend.openListener(impId, spec, control.name);
    } catch (error) {
      stopWithError(error);

      return;
    }

    if (state.phase !== 'opening') {
      listener.close();

      return;
    }

    const releaseTunnel = state.release;
    const releaseForward = forwards.register(listener.id, impId, owner);

    state.listener = listener;

    state.release = () => {
      releaseForward();
      releaseTunnel();
    };

    state.phase = 'listening';

    send({ type: 'listening', listener: listener.id, path: listener.path, port: listener.port });
    ignoreRejection(runForward(impId, listener), 'a failure closes the forward as lost');
  };

  const handleControl = (message: unknown): void => {
    const parsed = TunnelClientMessageSchema.safeParse(message);

    if (!parsed.success) {
      stopTunnel(TUNNEL_CLOSE_PROTOCOL, 'bad message');

      return;
    }

    const control = parsed.data;

    if (control.type === 'open' || control.type === 'listen' || control.type === 'accept') {
      startTunnel(control);

      return;
    }

    const stream = state.stream;

    if (state.phase !== 'open' || stream === null) {
      stopTunnel(TUNNEL_CLOSE_PROTOCOL, `${control.type} before opened`);

      return;
    }

    match(control)
      .with({ type: 'eof' }, () => {
        state.peerEof = true;

        stream.end();
      })
      .with({ type: 'ack' }, (ack) => {
        outputWindow.countAcked(ack.bytes);
      })
      .exhaustive();
  };

  const startTunnel = (control: TunnelStart): void => {
    if (state.phase !== 'waiting') {
      stopTunnel(TUNNEL_CLOSE_PROTOCOL, `${control.type} after the start`);

      return;
    }

    match(control)
      .with({ type: 'open' }, (open) => {
        const target: DialTarget = { network: 'tcp', address: `127.0.0.1:${String(open.port)}` };

        ignoreRejection(
          openTunnel(
            open.name,
            (impId) => allocateTunnel(open.name, impId),
            (impId) => backend.openDial(impId, target, open.name),
            `tunnel:${String(open.port)}`,
          ),
          'the client gets the error of a failed open',
        );
      })
      .with({ type: 'accept' }, (accept) => {
        ignoreRejection(
          openTunnel(
            accept.name,
            (impId) => allocateRelay(accept.name, accept.listener, impId),
            (impId) => backend.openAccept(impId, accept.listener, accept.connection, accept.name),
          ),
          'the client gets the error of a failed open',
        );
      })
      .with({ type: 'listen' }, (listen) => {
        ignoreRejection(openForward(listen), 'the client gets the error of a failed open');
      })
      .exhaustive();
  };

  const handleData = (data: Uint8Array): void => {
    const stream = state.stream;

    if (state.phase !== 'open' || stream === null || state.peerEof) {
      stopTunnel(TUNNEL_CLOSE_PROTOCOL, 'data outside an open tunnel');

      return;
    }

    const pending = peerAcks.countReceived(data.byteLength);

    if (data.byteLength > TUNNEL_MAX_FRAME_BYTES || pending > MAX_PENDING_BYTES) {
      stopTunnel(TUNNEL_CLOSE_PROTOCOL, 'past the window');

      return;
    }

    stream.write(data);
    peerAcks.sendAcks(() => stream.drained());
  };

  return {
    handleMessage: (message) => {
      if (state.phase === 'closed') {
        return;
      }

      if (message instanceof Uint8Array) {
        handleData(message);
      } else {
        handleControl(message);
      }
    },
    handleClose: () => {
      if (state.phase === 'closed') {
        return;
      }

      state.phase = 'closed';
      state.stream?.close();
      state.listener?.close();
      state.release();
      outputWindow.stop();
    },
  };
}

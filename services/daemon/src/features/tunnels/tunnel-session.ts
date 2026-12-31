import {
  TUNNEL_CLOSE_LOST,
  TUNNEL_CLOSE_NORMAL,
  TUNNEL_CLOSE_PROTOCOL,
  TUNNEL_MAX_FRAME_BYTES,
  TUNNEL_WINDOW_BYTES,
  TunnelClientMessageSchema,
} from '@impz/api';
import type { TunnelClientMessage, TunnelServerMessage } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { match } from 'ts-pattern';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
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
  readonly tryOpen: (impID: ImpID) => (() => void) | null;
}

export function createTunnelLimits(
  channels: TunnelChannels,
  max = MAX_TUNNELS_PER_IMP,
): TunnelLimits {
  const counts = channels.createCountedLimit(max);

  return { max, tryOpen: counts.tryClaim };
}

// a refusal, or an error that nobody planned for, which has no code
function buildErrorMessage(failure: unknown): TunnelServerMessage {
  return isRefused(failure)
    ? { type: 'error', code: failure.code, message: failure.message }
    : { type: 'error', message: getErrorMessage(failure) };
}

interface Reservations {
  readonly limits: TunnelLimits;
  readonly forwards: ReverseForwards;
}

// takes a place for the imp, and gives the function that gives it back
type Reserve = (impID: ImpID) => (() => void) | Refused;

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

    send(buildErrorMessage(error));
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

  const claimPlace = async (name: string, reserve: Reserve): Promise<ImpID | Refused> => {
    const impID = await backend.readImpID(name);

    if (isRefused(impID)) {
      return impID;
    }

    if (state.phase !== 'opening') {
      throw new Error('The client left before the imp lookup finished.');
    }

    const release = reserve(impID);

    if (isRefused(release)) {
      return release;
    }

    state.release = release;

    return impID;
  };

  const readOpeningImp = async (
    name: string,
    reserve: Reserve,
    procedure?: string,
  ): Promise<ImpID | null> => {
    state.phase = 'opening';

    const claimed = await toSettledResult(claimPlace(name, reserve));

    if (claimed.status === 'fulfilled' && !isRefused(claimed.value)) {
      return claimed.value;
    }

    const failure: unknown = claimed.status === 'fulfilled' ? claimed.value : claimed.reason;

    // The guest open records its own outcome. This refusal came before that call.
    if (procedure !== undefined) {
      const code = isRefused(failure) ? failure.code : 'INTERNAL_SERVER_ERROR';

      backend.recordRefusal(procedure, name, code);
    }

    stopWithError(failure);

    return null;
  };

  const openTunnel = async (
    name: string,
    reserve: Reserve,
    open: (impID: ImpID) => Promise<DialStream | Refused>,
    procedure?: string,
  ): Promise<void> => {
    const impID = await readOpeningImp(name, reserve, procedure);

    if (impID === null) {
      return;
    }

    let stream: DialStream | Refused;

    try {
      stream = await open(impID);
    } catch (error) {
      stopWithError(error);

      return;
    }

    if (isRefused(stream)) {
      stopWithError(stream);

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

  const allocateTunnel = (name: string, impID: ImpID): (() => void) | Refused => {
    const count = `${String(limits.max)} ${limits.max === 1 ? 'tunnel' : 'tunnels'}`;

    return (
      limits.tryOpen(impID) ?? buildRefused('TUNNEL_LIMIT', `${name} has ${count} open already`)
    );
  };

  const allocateRelay = (name: string, listener: string, impID: ImpID): (() => void) | Refused => {
    const relay = forwards.tryAccept(listener, impID, backend.owner);

    if ('refused' in relay) {
      return relay.refused === 'full'
        ? buildRefused('TUNNEL_LIMIT', 'the reverse forward has its most relays open already')
        : buildRefused('NOT_FOUND', `no reverse forward ${listener} of yours on ${name}`);
    }

    const release = allocateTunnel(name, impID);

    if (isRefused(release)) {
      relay.release();

      return release;
    }

    return () => {
      release();

      relay.release();
    };
  };

  // takes a client that the full forward can't serve, and closes it at once
  const stopGuestClient = async (impID: ImpID, listener: string, id: number): Promise<void> => {
    const stream = await backend.openAccept(impID, listener, id);

    if (!isRefused(stream)) {
      stream.close();
    }
  };

  const runForward = async (impID: ImpID, listener: GuestListener): Promise<void> => {
    try {
      await channels.runGuestListener(listener, {
        deliver: (id) => {
          send({ type: 'connection', id });

          return Promise.resolve();
        },
        refuse: (id) => stopGuestClient(impID, listener.id, id),
        isFull: () => forwards.isFull(listener.id),
      });
    } catch {}

    stopTunnel(TUNNEL_CLOSE_LOST, 'lost');
  };

  const openForward = async (control: TunnelListen): Promise<void> => {
    const where = control.network === 'tcp' ? String(control.port ?? 0) : (control.path ?? 'auto');
    const owner = backend.owner;

    const impID = await readOpeningImp(
      control.name,
      (id) => {
        if (owner === null) {
          return buildRefused(
            'FORBIDDEN',
            'A tagged tailnet node needs a stable ID to open a reverse forward.',
          );
        }

        return allocateTunnel(control.name, id);
      },
      `reverse:${where}`,
    );

    if (impID === null || owner === null) {
      return;
    }

    const spec: ListenSpec =
      control.network === 'tcp'
        ? { network: 'tcp', port: control.port ?? 0 }
        : { network: 'unix', path: control.path ?? null };

    let listener: GuestListener | Refused;

    try {
      listener = await backend.openListener(impID, spec, control.name);
    } catch (error) {
      stopWithError(error);

      return;
    }

    if (isRefused(listener)) {
      stopWithError(listener);

      return;
    }

    if (state.phase !== 'opening') {
      listener.close();

      return;
    }

    const releaseTunnel = state.release;
    const releaseForward = forwards.register(listener.id, impID, owner);

    state.listener = listener;

    state.release = () => {
      releaseForward();
      releaseTunnel();
    };

    state.phase = 'listening';

    send({ type: 'listening', listener: listener.id, path: listener.path, port: listener.port });
    ignoreRejection(runForward(impID, listener), 'a failure closes the forward as lost');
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
            (impID) => allocateTunnel(open.name, impID),
            (impID) => backend.openDial(impID, target, open.name),
            `tunnel:${String(open.port)}`,
          ),
          'the client gets the error of a failed open',
        );
      })
      .with({ type: 'accept' }, (accept) => {
        ignoreRejection(
          openTunnel(
            accept.name,
            (impID) => allocateRelay(accept.name, accept.listener, impID),
            (impID) => backend.openAccept(impID, accept.listener, accept.connection, accept.name),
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

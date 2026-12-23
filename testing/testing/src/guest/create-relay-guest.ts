import { randomBytes } from 'node:crypto';
import type { Socket } from 'node:net';
import { posix } from 'node:path';
import { Duplex } from 'node:stream';
import type { MessageInitShape } from '@bufbuild/protobuf';
import {
  ConnectionSchema,
  ErrorResponseSchema,
  FRAME_TYPES,
  ListeningSchema,
  OKSchema,
  RequestSchema,
  decodeMessageFrame,
  encodeFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { AgentFrame, ErrorSchema, Request } from '@impz/agent-protocol';
import type { StubAgentHandler } from '@impz/testing/stand-in/vm/start-stub-agent';
import type { TestGuest } from '../types';

export interface RelayGuest {
  readonly guest: TestGuest;
  readonly readFrame: StubAgentHandler;
}

interface GuestListener {
  readonly socket: Socket;
  readonly id: string;

  // the port or the socket path that a process in the imp connects to
  readonly target: number | string;
  readonly pending: Map<number, PromiseWithResolvers<Duplex>>;
  readonly counts: { next: number };
}

// The guest agent's listeners, after agent/internal/feature/listen and dial.Relay: it listens where
// impd asks, and `connect` plays a process in the imp that connects there. An op it has no side of is
// refused as an agent refuses an unknown one.
export function createRelayGuest(): RelayGuest {
  const listeners = new Map<string, GuestListener>();
  const targets = new Map<number | string, GuestListener>();
  const streams = new Map<Socket, Duplex>();

  const openListener = (socket: Socket, request: Readonly<Request>): void => {
    const id = randomBytes(8).toString('hex');
    const place = placeListener(request, id, new Set(targets.keys()));

    if ('refusal' in place) {
      sendError(socket, place.refusal);

      return;
    }

    const listener: GuestListener = {
      socket,
      id,
      target: place.port ?? place.path,
      pending: new Map(),
      counts: { next: 0 },
    };

    listeners.set(id, listener);
    targets.set(listener.target, listener);

    socket.once('close', () => {
      listeners.delete(id);

      // a later forward can have taken the socket path over
      if (targets.get(listener.target) === listener) {
        targets.delete(listener.target);
      }

      for (const waiting of listener.pending.values()) {
        waiting.reject(new Error(`the forward on ${String(listener.target)} ended`));
      }
    });

    socket.write(
      encodeMessageFrame(FRAME_TYPES.response, ListeningSchema, {
        ok: true,
        listener: id,
        ...place,
      }),
    );
  };

  const acceptConnection = (socket: Socket, request: Readonly<Request>): void => {
    const listener = listeners.get(request.listener ?? '');
    const pending = listener?.pending.get(request.connection ?? 0);

    if (listener === undefined || pending === undefined) {
      sendError(socket, {
        code: 'NO_CONNECTION',
        message: `no waiting connection ${String(request.connection)} on listener "${request.listener ?? ''}"`,
      });

      return;
    }

    listener.pending.delete(request.connection ?? 0);

    const stream = createGuestStream(socket);

    streams.set(socket, stream);

    socket.once('close', () => {
      streams.delete(socket);
    });

    socket.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
    pending.resolve(stream);
  };

  const readFrame = (socket: Socket, request: AgentFrame, frames: readonly AgentFrame[]): void => {
    if (frames.length > 1) {
      relayFrame(streams.get(socket), frames.at(-1));

      return;
    }

    socket.on('error', () => {});

    const parsed = decodeMessageFrame(RequestSchema, request);

    if (parsed.op === 'listen' || parsed.op === 'agent.listen') {
      openListener(socket, parsed);
    } else if (parsed.op === 'agent.accept') {
      acceptConnection(socket, parsed);
    } else {
      sendError(socket, { code: 'UNKNOWN_OP', message: `the test guest has no op ${parsed.op}` });
    }
  };

  const guest: TestGuest = {
    connect: (target) => {
      const listener = targets.get(target);
      const place = typeof target === 'number' ? `port ${String(target)}` : target;

      if (listener === undefined) {
        return Promise.reject(new Error(`no reverse forward listens on ${place}`));
      }

      listener.counts.next += 1;

      const id = listener.counts.next;
      const accept = Promise.withResolvers<Duplex>();

      listener.pending.set(id, accept);
      listener.socket.write(encodeMessageFrame(FRAME_TYPES.connection, ConnectionSchema, { id }));

      return accept.promise;
    },
  };

  return { guest, readFrame };
}

type AgentErrorInit = MessageInitShape<typeof ErrorSchema>;

type ListenPlace =
  | { readonly port: number; readonly path?: never }
  | { readonly path: string; readonly port?: never }
  | { readonly refusal: AgentErrorInit };

// listen.go's AgentRoot and ForwardRoot, and the folder the agent keeps its own sockets in
const AGENT_ROOT = '/run/imp/ssh-agent';
const FORWARD_ROOT = '/run/imp/forward';
const OWN_FOLDER = '/run/imp';

// where the listener goes, or the refusal of agent/internal/feature/dial/listenuser.go
function placeListener(
  request: Readonly<Request>,
  id: string,
  taken: ReadonlySet<number | string>,
): ListenPlace {
  const address = request.address ?? '';

  if (request.op === 'agent.listen') {
    return { path: `${AGENT_ROOT}/${id}/agent.sock` };
  }

  if (request.network === 'unix') {
    if (address === '') {
      return { path: `${FORWARD_ROOT}/${id}/sock` };
    }

    const path = posix.normalize(address);
    const folder = posix.dirname(path);

    if (path === '/') {
      return { refusal: { code: 'BAD_REQUEST', message: 'a unix socket path needs a name' } };
    }

    if (folder === OWN_FOLDER || folder.startsWith(`${OWN_FOLDER}/`)) {
      return {
        refusal: { code: 'BAD_REQUEST', message: `${address} leads to the agent's own sockets` },
      };
    }

    return { path };
  }

  const asked = Number(address.split(':').at(-1));
  const port = asked === 0 ? pickFreePort(taken) : asked;

  if (port < 1024) {
    return {
      refusal: {
        code: 'LISTEN_FAILED',
        message: `port ${String(port)} needs root in the imp; pick a port above 1023`,
      },
    };
  }

  if (taken.has(port)) {
    return {
      refusal: { code: 'LISTEN_FAILED', message: `listen on ${address}: address already in use` },
    };
  }

  return { port };
}

// the first port the stand-in hands out for a forward that asks for port 0
const FIRST_EPHEMERAL_PORT = 32_768;

function pickFreePort(taken: ReadonlySet<number | string>): number {
  let port = FIRST_EPHEMERAL_PORT;

  while (taken.has(port)) {
    port += 1;
  }

  return port;
}

function sendError(socket: Socket, error: AgentErrorInit): void {
  socket.end(encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, { error }));
}

// The process's side of an accepted connection. Its end sends STDOUT_EOF, as pumpOut does at EOF;
// a destroy drops the agent connection with no STDOUT_EOF, which impd reads as a reset.
function createGuestStream(socket: Socket): Duplex {
  const stream = new Duplex({
    read: () => {},
    write: (chunk: Uint8Array, _encoding, done) => {
      socket.write(encodeFrame(FRAME_TYPES.stdout, chunk), done);
    },
    final: (done) => {
      // the connection can end first, and then there is no one to tell
      if (socket.writable) {
        socket.write(encodeFrame(FRAME_TYPES.stdoutEof), done);
      } else {
        done();
      }
    },
    destroy: (error, done) => {
      socket.destroy();

      done(error);
    },
  });

  socket.once('close', () => {
    stream.push(null);
  });

  return stream;
}

// STDIN is what the process reads; STDIN_EOF half-closes it, as pumpIn's CloseWrite does
function relayFrame(stream: Duplex | undefined, frame: AgentFrame | undefined): void {
  if (stream === undefined || frame === undefined) {
    return;
  }

  if (frame.type === FRAME_TYPES.stdin) {
    stream.push(frame.payload);
  } else if (frame.type === FRAME_TYPES.stdinEof) {
    stream.push(null);
  }
}

import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  OKSchema,
  encodeFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { AgentFrame, Request } from '@impz/agent-protocol';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { TestDialHandler } from '../types';

interface GuestDialOptions {
  readonly socket: Socket;
  readonly request: Request;
  readonly imp: string;
  readonly handler: TestDialHandler | undefined;
}

// One connection that impd opens to a server in the imp, after agent/internal/feature/dial: the
// handler plays the server, and gives the server's side of the connection.
export function startGuestDial(options: Readonly<GuestDialOptions>): {
  readonly readFrame: (frame: AgentFrame) => void;
} {
  const socket = options.socket;
  const address = options.request.address ?? '';
  const isUnix = options.request.network === 'unix';

  const state: { server: Duplex | null; isInputOver: boolean; isOutputOver: boolean } = {
    server: null,
    isInputOver: false,
    isOutputOver: false,
  };

  const endOnceRelayed = (): void => {
    if (state.isInputOver && state.isOutputOver) {
      socket.end();
    }
  };

  const startRelay = (server: Duplex): void => {
    state.server = server;

    const accepted = encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true });

    if (server.destroyed) {
      socket.write(accepted, () => {
        socket.destroy();
      });

      return;
    }

    socket.write(accepted);

    server.on('data', (chunk: Uint8Array) => {
      socket.write(encodeFrame(FRAME_TYPES.stdout, chunk));
    });

    server.once('end', () => {
      state.isOutputOver = true;

      socket.write(encodeFrame(FRAME_TYPES.stdoutEof));

      endOnceRelayed();
    });

    // impd sends no more while the server reads nothing, as the agent's copy blocks on its write
    server.on('drain', () => {
      socket.resume();
    });

    // a server that goes before its output has ended resets the connection
    server.once('close', () => {
      if (!state.isOutputOver) {
        socket.destroy();
      }
    });

    socket.once('close', () => {
      server.destroy();
    });
  };

  const refuse = (error: unknown): void => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'DIAL_FAILED', message: getErrorMessage(error) },
      }),
    );
  };

  const openServer = (): Duplex | Promise<Duplex> => {
    if (options.handler === undefined) {
      throw new Error('the test impd runs no server; pass guest.dial to startTestImpd');
    }

    return options.handler({
      imp: options.imp,
      port: isUnix ? null : Number(address.split(':').at(-1)),
      path: isUnix ? address : null,
    });
  };

  const openRelay = async (): Promise<void> => {
    try {
      const opening = openServer();

      // An error of the stream shows as its close. A stream that has failed already reports it
      // before an await goes on, so one that came at once is heard here.
      if (opening instanceof Duplex) {
        opening.on('error', () => {});
      }

      const server = await opening;

      server.on('error', () => {});

      // the connection can end while the handler works, and its close event is then in the past
      if (socket.destroyed) {
        server.destroy();
      } else {
        startRelay(server);
      }
    } catch (error) {
      refuse(error);
    }
  };

  ignoreRejection(openRelay(), 'openRelay answers with what the handler threw');

  return {
    readFrame: (frame) => {
      if (frame.type === FRAME_TYPES.stdin) {
        // a copy, because the frame's bytes belong to the decoder's buffer
        const isTaken = state.server?.write(new Uint8Array(frame.payload));

        if (isTaken === false) {
          socket.pause();
        }
      } else if (frame.type === FRAME_TYPES.stdinEof) {
        state.isInputOver = true;
        state.server?.end();
        endOnceRelayed();
      }
    },
  };
}

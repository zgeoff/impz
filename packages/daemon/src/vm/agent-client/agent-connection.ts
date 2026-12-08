import type { Duplex } from 'node:stream';
import type { JsonValue } from '@bufbuild/protobuf';
import { buildFrameDecoder, encodeFrame, encodeJsonFrame } from '@impz/agent-protocol';
import type { AgentFrame, FrameType } from '@impz/agent-protocol';
import type { AgentDial } from '../imps-contract/agent-dial';
import { AgentDialError } from '../imps-contract/agent-dial-error';
import { AgentConnectTimeoutError } from './agent-connect-timeout-error';

const AGENT_PORT = 1024;

export interface AgentConnection {
  readonly send: (type: FrameType, payload?: Uint8Array) => void;
  readonly sendJson: (type: FrameType, value: JsonValue) => void;
  readonly drained: () => Promise<void>;
  readonly next: () => Promise<AgentFrame | null>;
  readonly close: () => void;
}

export class AgentError extends Error {
  readonly code: string;

  readonly detail: string;

  readonly data: unknown;

  constructor(code: string, detail: string, data?: unknown) {
    super(`${code}: ${detail}`);

    this.name = 'AgentError';
    this.code = code;
    this.detail = detail;
    this.data = data;
  }
}

interface DialFailure {
  error: unknown;
}

export async function openAgentConnection(
  dial: AgentDial,
  timeoutMs = 2000,
): Promise<AgentConnection> {
  const abort = new AbortController();

  const dialFailure: DialFailure = { error: undefined };
  const connecting = noteDialFailure(dial.connect(AGENT_PORT, abort.signal), dialFailure);
  const timeout = Symbol('timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;

  const expiry = new Promise<typeof timeout>((resolve) => {
    timer = setTimeout(() => {
      resolve(timeout);
    }, timeoutMs);
  });

  try {
    const winner = await Promise.race([connecting, expiry]);

    if (winner === timeout) {
      abort.abort();

      // a stream that connected as the caller gave up has no owner
      void destroyLateStream(connecting);

      // a dial that honours the abort rejects at once, and its failure names the stage it reached
      await Promise.resolve();

      const failure = dialFailure.error;
      const dialed = failure instanceof AgentDialError ? failure : null;

      throw new AgentConnectTimeoutError(timeoutMs, dialed);
    }

    return wrapConnection(winner);
  } finally {
    clearTimeout(timer);
  }
}

async function noteDialFailure(connecting: Promise<Duplex>, failure: DialFailure): Promise<Duplex> {
  try {
    return await connecting;
  } catch (error) {
    failure.error = error;
    throw error;
  }
}

async function destroyLateStream(connecting: Promise<Duplex>): Promise<void> {
  try {
    const late = await connecting;

    late.destroy();
  } catch {
    // the dial failed, so no stream is left to destroy
  }
}

// A paused socket pushes back on the guest through vsock, so a reader that falls behind slows the
// agent instead of queueing without bound.
const PAUSE_FRAMES = 64;
const RESUME_FRAMES = 16;

function wrapConnection(socket: Duplex): AgentConnection {
  const decoder = buildFrameDecoder();
  const frames: AgentFrame[] = [];

  const state: { ended: boolean; failure: Error | null; wake: (() => void) | null } = {
    ended: false,
    failure: null,
    wake: null,
  };

  const resolveWaiter = (): void => {
    state.wake?.();
    state.wake = null;
  };

  const handleData = (chunk: Uint8Array): void => {
    try {
      frames.push(...decoder.push(chunk));

      if (frames.length >= PAUSE_FRAMES) {
        socket.pause();
      }
    } catch (error) {
      state.failure = error instanceof Error ? error : new Error(String(error));

      socket.destroy();
    }

    resolveWaiter();
  };

  socket.removeAllListeners('error');
  socket.removeAllListeners('close');
  socket.on('data', handleData);

  socket.on('error', (error) => {
    state.failure ??= error;

    resolveWaiter();
  });

  socket.on('close', () => {
    if (state.failure === null) {
      try {
        decoder.end();
      } catch (error) {
        state.failure = error instanceof Error ? error : new Error(String(error));
      }
    }

    state.ended = true;

    resolveWaiter();
  });

  socket.resume();

  if (socket.destroyed) {
    state.ended = true;
  }

  const waitForData = (): Promise<void> =>
    new Promise((resolve) => {
      state.wake = resolve;
    });

  const readNext = async (): Promise<AgentFrame | null> => {
    for (;;) {
      const frame = frames.shift();
      const error = state.failure;

      if (frame !== undefined) {
        if (frames.length <= RESUME_FRAMES && socket.isPaused()) {
          socket.resume();
        }

        return frame;
      }

      if (error !== null) {
        throw error;
      }

      if (state.ended) {
        return null;
      }

      await waitForData();
    }
  };

  return {
    send: (type, payload) => {
      if (!socket.destroyed) {
        socket.write(encodeFrame(type, payload));
      }
    },
    sendJson: (type, value) => {
      if (!socket.destroyed) {
        socket.write(encodeJsonFrame(type, value));
      }
    },
    drained: () =>
      new Promise((resolve) => {
        if (socket.destroyed || socket.writableLength < socket.writableHighWaterMark) {
          resolve();

          return;
        }

        const stopWaiting = (): void => {
          socket.off('drain', stopWaiting);
          socket.off('close', stopWaiting);

          resolve();
        };

        socket.on('drain', stopWaiting);
        socket.on('close', stopWaiting);
      }),
    next: readNext,
    close: () => {
      socket.destroy();
    },
  };
}

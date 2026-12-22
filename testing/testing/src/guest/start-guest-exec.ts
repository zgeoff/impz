import type { Socket } from 'node:net';
import {
  ExitSchema,
  FRAME_TYPES,
  ResizeSchema,
  SignalSchema,
  StartedSchema,
  decodeMessageFrame,
  encodeFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { AgentFrame, Request } from '@impz/agent-protocol';
import { ignoreRejection } from '@zgeoff/std';
import type { TestExec, TestExecHandler, TestExecOutput, TestExecSize, TestExit } from '../types';

export interface GuestExecOptions {
  // the connection impd opened for this exec, and the request it sent on it
  readonly socket: Socket;
  readonly request: Request;
  readonly imp: string;
  readonly pid: number;
  readonly handler: TestExecHandler;
  readonly reportError: (error: unknown) => void;
}

export interface GuestExec {
  // each frame impd sends after the request
  readonly readFrame: (frame: AgentFrame) => void;

  // ends the connection with no exit, as a VM that stops does
  readonly end: () => void;
}

// The agent's side of one exec, after agent/internal/feature/exec/exec.go: it answers STARTED, hands
// the frames impd sends to the handler, and answers EXIT with what the handler returns.
export function startGuestExec(options: Readonly<GuestExecOptions>): GuestExec {
  const socket = options.socket;
  const request = options.request;
  const tty = request.tty ?? false;
  const killGraceMs = readKillGraceMs(request);

  const closed = new AbortController();

  const stdin = createStdin();
  const signals = createListeners<number>(options.reportError);
  const sizes = createListeners<TestExecSize>(options.reportError);
  const state = { exited: false };

  const end = (): void => {
    closed.abort();
    stdin.close();
    socket.destroy();
  };

  socket.once('close', end);

  const writeFrame = (frame: Uint8Array): void => {
    if (!state.exited && !closed.signal.aborted && socket.writable) {
      socket.write(frame);
    }
  };

  const createOutput = (type: typeof FRAME_TYPES.stdout | typeof FRAME_TYPES.stderr) => {
    const output: TestExecOutput = {
      write: (chunk) => {
        const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;

        if (bytes.byteLength > 0) {
          writeFrame(encodeFrame(type, bytes));
        }
      },
    };

    return output;
  };

  const stdout = createOutput(FRAME_TYPES.stdout);

  const run: TestExec = {
    imp: options.imp,
    argv: [...request.argv],
    env: readEnv(request.env),
    cwd: request.cwd ?? null,
    user: request.user ?? null,
    tty,
    size: tty ? readSize(request) : null,
    onResize: sizes.add,
    dropSysAdmin: request.dropSysAdmin ?? false,
    killGraceMs,
    stdin: stdin.stream,
    stdout,

    // a terminal has one output, which the agent sends as stdout
    stderr: tty ? stdout : createOutput(FRAME_TYPES.stderr),
    onSignal: signals.add,
    closed: closed.signal,
    drop: end,
  };

  const writeExit = (exit: Readonly<TestExit>): void => {
    const signal = exit.signal ?? 0;
    const code = signal === 0 ? exit.code : 128 + signal;

    // the connection stays open until impd closes it, as the agent's does
    writeFrame(encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, { code, signal }));

    state.exited = true;
  };

  // a wait on `closed` rejects when the connection ends, which is no broken handler
  const runHandler = async (): Promise<void> => {
    try {
      const exit = await options.handler(run);

      writeExit(exit);
    } catch (error) {
      if (!(closed.signal.aborted && isAbortError(error))) {
        options.reportError(error);

        end();
      }
    }
  };

  writeFrame(
    encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
      pid: options.pid,
      ...(killGraceMs !== null && { killGraceMs }),
    }),
  );

  ignoreRejection(runHandler(), 'runHandler reports what the handler threw');

  return {
    readFrame: (frame) => {
      if (frame.type === FRAME_TYPES.stdin) {
        stdin.write(frame.payload);
      } else if (frame.type === FRAME_TYPES.stdinEof && !tty) {
        // a terminal has no EOF to give; its client sends ^D itself
        stdin.close();
      } else if (frame.type === FRAME_TYPES.resize && tty) {
        const size = decodeMessageFrame(ResizeSchema, frame);

        sizes.send({ cols: size.cols, rows: size.rows });
      } else if (frame.type === FRAME_TYPES.signal && !state.exited) {
        const signal = decodeMessageFrame(SignalSchema, frame).signal;

        if (signal > 0) {
          signals.send(signal);
        }
      }
    },
    end,
  };
}

// agent/internal/feature/exec/group.go's MaxKillGrace
const MAX_KILL_GRACE_MS = 60_000;

// the grace the agent applies, which STARTED names; a terminal gets none
function readKillGraceMs(request: Readonly<Request>): number | null {
  const asked = request.killGraceMs ?? 0;

  return request.tty === true || asked === 0 ? null : Math.min(asked, MAX_KILL_GRACE_MS);
}

function createStdin() {
  const state: { controller: ReadableStreamDefaultController<Uint8Array> | null } = {
    controller: null,
  };

  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      state.controller = controller;
    },
    cancel: () => {
      state.controller = null;
    },
  });

  return {
    stream,
    write: (bytes: Uint8Array): void => {
      // a copy, because the frame's bytes belong to the decoder's buffer
      state.controller?.enqueue(new Uint8Array(bytes));
    },
    close: (): void => {
      state.controller?.close();
      state.controller = null;
    },
  };
}

// A listener added late gets every value sent before it, so a handler that awaits before it listens
// misses no signal.
function createListeners<Value>(reportError: (error: unknown) => void) {
  const listeners: ((value: Value) => void)[] = [];
  const sent: Value[] = [];

  const call = (listener: (value: Value) => void, value: Value): void => {
    try {
      listener(value);
    } catch (error) {
      reportError(error);
    }
  };

  return {
    add: (listener: (value: Value) => void): void => {
      listeners.push(listener);

      for (const value of sent) {
        call(listener, value);
      }
    },
    send: (value: Value): void => {
      sent.push(value);

      // a copy, because a listener added now has already had this value from `add`
      const present = [...listeners];

      for (const listener of present) {
        call(listener, value);
      }
    },
  };
}

function readEnv(entries: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    entries.map((entry) => {
      const [name = '', ...value] = entry.split('=');

      return [name, value.join('=')];
    }),
  );
}

// the size agent/internal/feature/launch/launch.go gives a terminal that asks for none
const DEFAULT_SIZE: TestExecSize = { cols: 80, rows: 24 };

function readSize(request: Readonly<Request>): TestExecSize {
  const cols = request.cols ?? 0;
  const rows = request.rows ?? 0;

  return cols === 0 || rows === 0 ? DEFAULT_SIZE : { cols, rows };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

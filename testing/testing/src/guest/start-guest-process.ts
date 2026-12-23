import type { AgentFrame, Request } from '@impz/agent-protocol';
import { FRAME_TYPES, ResizeSchema, SignalSchema, decodeMessageFrame } from '@impz/agent-protocol';
import { ignoreRejection } from '@zgeoff/std';
import type { TestExec, TestExecHandler, TestExecOutput, TestExecSize, TestExit } from '../types';
import { readTerminalSize } from './read-terminal-size';

export interface GuestExit {
  readonly code: number;

  // the number of the signal that killed the process, and 0 when none did
  readonly signal: number;
}

export interface GuestProcessOptions {
  readonly request: Request;
  readonly imp: string;
  readonly handler: TestExecHandler;
  readonly killGraceMs: number | null;
  readonly onOutput: (channel: 'stdout' | 'stderr', bytes: Uint8Array) => void;
  readonly onExit: (exit: GuestExit) => void;

  // the handler asked to drop its connection
  readonly onDrop: () => void;

  // the handler threw, which its test hears of through reportError
  readonly onBroken: () => void;
  readonly reportError: (error: unknown) => void;
}

export interface GuestProcess {
  // each frame impd sends after the request
  readonly readFrame: (frame: AgentFrame) => void;
  readonly resize: (size: TestExecSize) => void;

  // delivers the signal, and says whether the handler listens for signals
  readonly signal: (signal: number) => boolean;

  // ends the process with no exit, as a VM that stops does
  readonly end: () => void;
}

// One process in the guest, which the handler plays: it gets what impd sends and returns the exit.
export function startGuestProcess(options: Readonly<GuestProcessOptions>): GuestProcess {
  const request = options.request;
  const tty = request.tty ?? false;

  const closed = new AbortController();

  const stdin = createStdin();
  const signals = createListeners<number>(options.reportError);
  const sizes = createListeners<TestExecSize>(options.reportError);
  const state = { isOver: false };

  const end = (): void => {
    state.isOver = true;

    closed.abort();
    stdin.close();
  };

  const createOutput = (channel: 'stdout' | 'stderr') => {
    const output: TestExecOutput = {
      write: (chunk) => {
        const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;

        if (bytes.byteLength > 0 && !state.isOver) {
          options.onOutput(channel, bytes);
        }
      },
    };

    return output;
  };

  const stdout = createOutput('stdout');

  const run: TestExec = {
    imp: options.imp,
    argv: [...request.argv],
    env: readEnv(request.env),
    cwd: request.cwd ?? null,
    user: request.user ?? null,
    session: request.session ?? null,
    tty,
    size: tty ? readTerminalSize(request) : null,
    onResize: sizes.add,
    dropSysAdmin: request.dropSysAdmin ?? false,
    killGraceMs: options.killGraceMs,
    stdin: stdin.stream,
    stdout,

    // a terminal has one output, which the agent sends as stdout
    stderr: tty ? stdout : createOutput('stderr'),
    onSignal: signals.add,
    closed: closed.signal,
    drop: options.onDrop,
  };

  const finish = (exit: Readonly<TestExit>): void => {
    if (state.isOver) {
      return;
    }

    state.isOver = true;

    const signal = exit.signal ?? 0;

    options.onExit({ code: signal === 0 ? exit.code : 128 + signal, signal });
  };

  // a wait on `closed` rejects when the process ends, which is no broken handler
  const runHandler = async (): Promise<void> => {
    try {
      const exit = await options.handler(run);

      finish(exit);
    } catch (error) {
      if (!(closed.signal.aborted && isAbortError(error))) {
        options.reportError(error);
        options.onBroken();
      }
    }
  };

  // a turn later, so the caller holds the process before the handler's first output
  queueMicrotask(() => {
    ignoreRejection(runHandler(), 'runHandler reports what the handler threw');
  });

  const sendSignal = (signal: number): boolean => {
    if (!state.isOver && signal > 0) {
      signals.send(signal);
    }

    return signals.isHeard();
  };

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
      } else if (frame.type === FRAME_TYPES.signal) {
        sendSignal(decodeMessageFrame(SignalSchema, frame).signal);
      }
    },
    resize: sizes.send,
    signal: sendSignal,
    end,
  };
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
    isHeard: (): boolean => listeners.length > 0,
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

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

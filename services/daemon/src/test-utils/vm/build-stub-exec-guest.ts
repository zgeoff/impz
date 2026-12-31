import type { AgentExecRequest, ExecEvent, ExecStream } from '../../vm/agent-client/exec-stream';
import { createTestBackground } from '../platform/create-test-background';

interface StubExecGuestOptions {
  readonly oldAgent?: boolean;

  readonly wait?: (durationMs: number) => Promise<void>;
}

export function buildStubExecGuest(options: Readonly<StubExecGuestOptions> = {}) {
  const oldAgent = options.oldAgent ?? false;
  const wait = options.wait ?? Bun.sleep;

  const files = new Map<string, Uint8Array>();

  const requests: AgentExecRequest[] = [];
  const signals: string[] = [];
  const closed: string[] = [];

  const openExec = (_name: string, request: Readonly<AgentExecRequest>): Promise<ExecStream> => {
    requests.push(request);

    const [program = '', flag = '', script = '', readPath = '', writePath = ''] = request.argv;

    if (program === 'head' && flag === '-c') {
      return Promise.resolve(buildReadStream(files, Number(script), readPath));
    }

    if (program === '/bin/sh' && request.argv.length === 5) {
      return Promise.resolve(
        buildWriteStream(writePath, (data) => {
          files.set(writePath, data);
        }),
      );
    }

    const command = program === '/bin/sh' ? script : request.argv.join(' ');

    const stream = createShellStream(command, wait, (signal) => {
      signals.push(`${command}:${String(signal)}`);
    });

    return Promise.resolve({
      ...stream,
      groupKill: !oldAgent && request.killGraceMs !== undefined,
      close: () => {
        closed.push(command);
      },
    });
  };

  return { files, requests, signals, closed, openExec };
}

function buildReadStream(files: ReadonlyMap<string, Uint8Array>, count: number, path: string) {
  const stream = buildEventStream();
  const content = files.get(path);

  if (content === undefined) {
    stream.emitText(
      'stderr',
      `head: cannot open '${path}' for reading: No such file or directory\n`,
    );

    stream.emit({ type: 'exit', code: 1, signal: 0 });
  } else {
    stream.emit({ type: 'stdout', data: content.subarray(0, count) });
    stream.emit({ type: 'exit', code: 0, signal: 0 });
  }

  return stream.toExecStream();
}

type StreamHooks = Partial<Pick<ExecStream, 'writeStdin' | 'closeStdin' | 'sendSignal'>>;

interface EventQueue {
  readonly events: ExecEvent[];
  wake: (() => void) | null;
}

function buildEventStream() {
  const queue: EventQueue = { events: [], wake: null };

  const emit = (event: ExecEvent): void => {
    queue.events.push(event);
    queue.wake?.();
  };

  const waitForEvent = async (): Promise<ExecEvent> => {
    for (;;) {
      const event = queue.events.shift();

      if (event !== undefined) {
        return event;
      }

      await new Promise<void>((resolve) => {
        queue.wake = resolve;
      });
    }
  };

  return {
    emit,
    emitText: (type: 'stdout' | 'stderr', text: string) => {
      emit({ type, data: new TextEncoder().encode(text) });
    },
    toExecStream: (hooks: Readonly<StreamHooks> = {}): ExecStream => ({
      pid: 42,
      session: null,
      created: true,
      groupKill: false,
      output: null,
      writeStdin: hooks.writeStdin ?? (() => {}),
      stdinDrained: () => Promise.resolve(),
      closeStdin: hooks.closeStdin ?? (() => {}),
      resize: () => {},
      sendSignal: hooks.sendSignal ?? (() => {}),
      events: () => readEvents(waitForEvent),
      close: () => {},
    }),
  };
}

async function* readEvents(
  next: () => Promise<ExecEvent>,
): AsyncGenerator<ExecEvent, void, undefined> {
  for (;;) {
    const event = await next();

    yield event;

    if (event.type === 'exit') {
      return;
    }
  }
}

function buildWriteStream(path: string, store: (data: Uint8Array) => void) {
  const stream = buildEventStream();
  const chunks: Uint8Array[] = [];

  return stream.toExecStream({
    writeStdin: (data) => {
      chunks.push(data);
    },
    closeStdin: () => {
      if (path.startsWith('/readonly/')) {
        stream.emitText(
          'stderr',
          `mkdir: can't create directory '/readonly': Read-only file system\n`,
        );

        stream.emit({ type: 'exit', code: 1, signal: 0 });

        return;
      }

      store(new Uint8Array(Buffer.concat(chunks)));

      stream.emit({ type: 'exit', code: 0, signal: 0 });
    },
  });
}

const SIGKILL = 9;
const SIGTERM = 15;

function createShellStream(
  command: string,
  wait: (durationMs: number) => Promise<void>,
  recordSignal: (signal: number) => void,
) {
  const stream = buildEventStream();
  const [verb = '', ...rest] = command.split(' ');

  if (verb === 'echo') {
    stream.emitText('stdout', `${rest.join(' ')}\n`);
    stream.emit({ type: 'exit', code: 0, signal: 0 });
  }

  if (verb === 'wait') {
    const runWait = async () => {
      await wait(Number(rest[0]));

      stream.emitText('stdout', 'waited\n');
      stream.emit({ type: 'exit', code: 0, signal: 0 });
    };

    createTestBackground().run('wait as the guest', runWait);
  }

  // prints, then prints the rest after the wait, and runs until a signal ends it
  if (verb === 'talk') {
    const runTalk = async () => {
      stream.emitText('stdout', 'first\n');

      await wait(Number(rest[0]));

      stream.emitText('stdout', 'rest\n');
    };

    createTestBackground().run('talk as the guest', runTalk);
  }

  if (verb === 'kill') {
    stream.emit({ type: 'exit', code: 0, signal: 0 });
  }

  if (verb === 'fail') {
    stream.emitText('stdout', 'partial');
    stream.emitText('stderr', 'boom');
    stream.emit({ type: 'exit', code: 3, signal: 0 });
  }

  if (verb === 'flood') {
    const size = Number(rest[0]);

    const body = new Uint8Array(size).fill(120);

    body.set(new TextEncoder().encode('HEAD'), 0);
    body.set(new TextEncoder().encode('TAIL'), size - 4);

    for (let offset = 0; offset < size; offset += 4096) {
      stream.emit({ type: 'stdout', data: body.subarray(offset, offset + 4096) });
    }

    stream.emit({ type: 'exit', code: 0, signal: 0 });
  }

  return stream.toExecStream({
    writeStdin: (data) => {
      if (verb === 'cat') {
        stream.emit({ type: 'stdout', data });
      }
    },
    closeStdin: () => {
      if (verb === 'cat') {
        stream.emit({ type: 'exit', code: 0, signal: 0 });
      }
    },
    sendSignal: (signal) => {
      recordSignal(signal);

      const ignored = verb === 'stubborn' && signal === SIGTERM;

      if (!ignored && (signal === SIGTERM || signal === SIGKILL)) {
        stream.emit({ type: 'exit', code: 128 + signal, signal });
      }
    },
  });
}

import invariant from 'tiny-invariant';
import type { TestExec, TestExecHandler, TestExit } from '../../types';

interface StubShellOptions {
  // the time that `wait <ms>` and `talk <ms>` take; with none, they take the real time
  readonly wait?: (durationMs: number) => Promise<void>;
}

interface StubCommand {
  readonly run: TestExec;
  readonly args: readonly string[];
  readonly stdin: ReadableStream<Uint8Array>;
  readonly files: Map<string, Uint8Array>;
  readonly wait: (durationMs: number) => Promise<void>;
}

const COMMANDS = new Map<string, (command: Readonly<StubCommand>) => TestExit | Promise<TestExit>>([
  ['cat', runCat],
  ['echo', runEcho],
  ['fail', runFail],
  ['flood', runFlood],
  ['head', runHead],
  ['talk', runTalk],
  ['wait', runWait],
  ['write', runWrite],
]);

const SIGINT = 2;
const SIGKILL = 9;

// The commands of an imp for the `exec` of the fake guest, run as an argv or through `/bin/sh -c`:
// cat, echo, fail, flood, head, talk and wait, and the script that writes a file. Every other
// command runs until a signal or its client ends it, and `stubborn` ends on SIGKILL alone.
export function createStubShell(options: Readonly<StubShellOptions> = {}) {
  const wait = options.wait ?? Bun.sleep;

  const files = new Map<string, Uint8Array>();

  const requests: TestExec[] = [];
  const input: string[] = [];
  const signals: string[] = [];
  const closed: string[] = [];

  const exec: TestExecHandler = async (run) => {
    requests.push(run);

    const command = parseCommand(run.argv);
    const stdin = createKeptStream();
    const ended = Promise.withResolvers<TestExit>();
    const state = { isOver: false };

    run.onSignal((signal) => {
      input.push(`signal:${String(signal)}`);
      signals.push(`${command.text}:${String(signal)}`);

      if (signal === SIGKILL || command.verb !== 'stubborn') {
        ended.resolve({ code: 0, signal });
      }
    });

    run.onResize((size) => {
      input.push(`resize:${String(size.cols)}x${String(size.rows)}`);
    });

    run.closed.addEventListener('abort', () => {
      if (!state.isOver) {
        closed.push(command.text);
      }

      ended.resolve({ code: 0 });
    });

    const readKeys = async (): Promise<TestExit> => {
      for await (const chunk of run.stdin) {
        const text = new TextDecoder().decode(chunk);

        input.push(text);
        stdin.write(chunk);

        if (run.tty && text.includes('\u0003')) {
          return { code: 0, signal: SIGINT };
        }
      }

      stdin.close();

      return ended.promise;
    };

    const runCommand = COMMANDS.get(command.verb) ?? (() => ended.promise);
    const exiting = runCommand({ run, args: command.args, stdin: stdin.stream, files, wait });

    const exit = await Promise.race([ended.promise, readKeys(), exiting]);

    state.isOver = true;

    return exit;
  };

  return {
    exec,
    files,
    requests,

    // what the commands got, in order: the text they read on stdin, `resize:<cols>x<rows>` for a
    // new terminal size, and `signal:<signal>`
    input,

    // `<command>:<signal>` for each signal
    signals,

    // each command whose client left while it ran
    closed,
  };
}

interface ParsedCommand {
  readonly text: string;
  readonly verb: string;
  readonly args: readonly string[];
}

function parseCommand(argv: readonly string[]): ParsedCommand {
  const [program = '', , script = '', , path] = argv;

  if (program !== '/bin/sh') {
    return { text: argv.join(' '), verb: program, args: argv.slice(1) };
  }

  // the script that writes a file takes its path as $1
  if (path !== undefined && script.includes('cat > "$')) {
    return { text: script, verb: 'write', args: [path] };
  }

  const [verb = '', ...args] = script.split(' ');

  return { text: script, verb, args };
}

// The command's side of stdin, which it may leave unread. Bun 1.5.0 stalls a tee with a branch that
// nobody reads.
function createKeptStream() {
  const held: { controller: ReadableStreamDefaultController<Uint8Array> | null } = {
    controller: null,
  };

  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      held.controller = controller;
    },
  });

  const controller = held.controller;

  invariant(controller !== null, 'a stream starts as it is created');

  return {
    stream,
    write: (chunk: Uint8Array): void => {
      controller.enqueue(chunk);
    },
    close: (): void => {
      controller.close();
    },
  };
}

async function runCat(command: Readonly<StubCommand>): Promise<TestExit> {
  for await (const chunk of command.stdin) {
    command.run.stdout.write(chunk);
  }

  return { code: 0 };
}

function runEcho(command: Readonly<StubCommand>): TestExit {
  command.run.stdout.write(`${command.args.join(' ')}\n`);

  return { code: 0 };
}

function runFail(command: Readonly<StubCommand>): TestExit {
  command.run.stdout.write('partial');
  command.run.stderr.write('boom');

  return { code: 3 };
}

// `flood <bytes>` prints that many bytes, from HEAD to TAIL, in writes of 4 KiB
function runFlood(command: Readonly<StubCommand>): TestExit {
  const body = Buffer.alloc(Number(command.args[0]), 'x');

  body.write('HEAD', 0);
  body.write('TAIL', body.length - 4);

  for (let offset = 0; offset < body.length; offset += 4096) {
    command.run.stdout.write(body.subarray(offset, offset + 4096));
  }

  return { code: 0 };
}

// `head -c <bytes> <path>`
function runHead(command: Readonly<StubCommand>): TestExit {
  const [, count = '', path = ''] = command.args;
  const content = command.files.get(path);

  if (content === undefined) {
    command.run.stderr.write(
      `head: cannot open '${path}' for reading: No such file or directory\n`,
    );

    return { code: 1 };
  }

  command.run.stdout.write(content.subarray(0, Number(count)));

  return { code: 0 };
}

// prints, prints the rest after the wait, and runs until a signal or its client ends it
async function runTalk(command: Readonly<StubCommand>): Promise<TestExit> {
  command.run.stdout.write('first\n');

  await command.wait(Number(command.args[0]));

  command.run.stdout.write('rest\n');

  return Promise.withResolvers<TestExit>().promise;
}

async function runWait(command: Readonly<StubCommand>): Promise<TestExit> {
  await command.wait(Number(command.args[0]));

  command.run.stdout.write('waited\n');

  return { code: 0 };
}

async function runWrite(command: Readonly<StubCommand>): Promise<TestExit> {
  const [path = ''] = command.args;

  const content = await new Response(command.stdin).bytes();

  if (path.startsWith('/readonly/')) {
    command.run.stderr.write("mkdir: can't create directory '/readonly': Read-only file system\n");

    return { code: 1 };
  }

  command.files.set(path, content);

  return { code: 0 };
}

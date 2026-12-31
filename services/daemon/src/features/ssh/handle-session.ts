import { CONSOLE_SHELL } from '@impz/api';
import type { AcceptConnection, PseudoTtyInfo, ServerChannel, Session } from 'ssh2';
import { match } from 'ts-pattern';
import type { ProgramEvent, ProgramStart, ProgramStream } from '../../services/programs/types';
import { isOpenFailure } from './create-login-calls';
import { createCloseSignal, startChannelInput, writeToChannel } from './run-channel-relay';
import type { GuestChannels, SessionContext } from './types';

// OpenSSH's default AcceptEnv takes only these variables.
const ACCEPTED_ENV = /^(?:LANG|LC_[A-Z_]+)$/u;

// ssh2 passes no accept or reject for a request that wants no reply, and OpenSSH sends env,
// window-change and signal that way.
type Reply = (() => void) | undefined;

interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

type Program = { readonly kind: 'command'; readonly command: string } | { readonly kind: 'sftp' };

export function handleSession(session: Session, context: SessionContext): void {
  const channels = context.channels;

  const state: {
    pty: PseudoTtyInfo | null;
    started: boolean;
    stream: ProgramStream | null;
    env: Map<string, string>;
  } = { pty: null, started: false, stream: null, env: new Map() };

  session.on('pty', (accept: Reply, reject: Reply, info) => {
    if (state.started) {
      reject?.();

      return;
    }

    state.pty = info;
    accept?.();
  });

  session.on('window-change', (accept: Reply, _reject: Reply, info) => {
    if (state.pty !== null) {
      state.pty = { ...state.pty, cols: info.cols, rows: info.rows };
    }

    if (isTerminalSize(info)) {
      state.stream?.resize(info.cols, info.rows);
    }

    accept?.();
  });

  session.on('env', (accept: Reply, reject: Reply, info) => {
    if (state.started || !ACCEPTED_ENV.test(info.key)) {
      reject?.();

      return;
    }

    state.env.set(info.key, info.val);
    accept?.();
  });

  session.on('signal', (accept: Reply, reject: Reply, info) => {
    const signal = channels.findSignalNumber(`SIG${info.name}`);

    if (signal === undefined || state.stream === null) {
      reject?.();

      return;
    }

    state.stream.sendSignal(signal);
    accept?.();
  });

  // OpenSSH wants no reply to auth-agent, so a later forwarding failure shows on stderr instead.
  session.on('auth-agent', (accept: Reply, reject: Reply) => {
    if (state.started) {
      reject?.();

      return;
    }

    context.agent.enable();
    accept?.();
  });

  session.on('x11', (_accept: Reply, reject: Reply) => {
    reject?.();
  });

  const start = async (
    accept: AcceptConnection<ServerChannel>,
    program: Program,
  ): Promise<void> => {
    state.started = true;

    const channel = accept();

    try {
      await runProgram(channel, program);
    } catch (error) {
      context.log.warn('{error}', {
        imp: context.calls.name,
        error: channels.formatFailure(error),
      });

      channel.destroy();
    }
  };

  const runProgram = async (channel: ServerChannel, program: Program): Promise<void> => {
    const isCommand = match(program)
      .with({ kind: 'command' }, () => true)
      .with({ kind: 'sftp' }, () => false)
      .exhaustive();

    const tty = isCommand && state.pty !== null;
    const closed = createCloseSignal(channel);

    channel.once('close', () => {
      state.stream?.close();
    });

    // Without a pty the client's terminal is not raw, and a \r would show.
    const newline = tty ? '\r\n' : '\n';

    const guest = await context.calls.waitForProgramGuest();

    const agentSocket =
      isCommand && !isOpenFailure(guest) ? await readAgentSocket(channel, newline) : null;

    const startSize = tty ? findSize() : null;

    const programStart = buildStart(program, {
      env: buildEnv(tty, agentSocket),
      tty,
      ...startSize,
    });

    const stream = isOpenFailure(guest)
      ? guest
      : await context.calls.openProgram(programStart, closed);

    if (isOpenFailure(stream)) {
      channel.stderr.write(`imp: ${stream.reason}${newline}`);
      channel.exit(255);
      channel.end();

      return;
    }

    if (closed.aborted) {
      stream.close();

      return;
    }

    state.stream = stream;

    const size = tty ? findSize() : null;

    if (size !== null && (size.cols !== startSize?.cols || size.rows !== startSize.rows)) {
      stream.resize(size.cols, size.rows);
    }

    startChannelInput(channel, {
      write: stream.writeStdin,
      drained: stream.stdinDrained,
      end: stream.closeStdin,
    });

    try {
      await sendOutput(channel, stream, { newline, closed, getSignalName: channels.getSignalName });
    } finally {
      stream.close();
    }
  };

  // OpenSSH sends a 0x0 pty when its own stdin is not a terminal, and the agent then uses 80x24.
  const findSize = (): TerminalSize | null =>
    state.pty !== null && isTerminalSize(state.pty)
      ? { cols: state.pty.cols, rows: state.pty.rows }
      : null;

  const readAgentSocket = async (
    channel: ServerChannel,
    newline: string,
  ): Promise<string | null> => {
    const socket = await context.agent.readSocket();

    if (isOpenFailure(socket)) {
      channel.stderr.write(`imp: no agent forwarding: ${socket.reason}${newline}`);

      return null;
    }

    return socket;
  };

  const buildEnv = (tty: boolean, agentSocket: string | null): readonly string[] => {
    const env = [...state.env].map(([key, value]) => `${key}=${value}`);

    env.push(...context.sshEnv);

    if (agentSocket !== null) {
      env.push(`SSH_AUTH_SOCK=${agentSocket}`);
    }

    if (tty && state.pty !== null && state.pty.term !== '') {
      env.push(`TERM=${state.pty.term}`);
    }

    return env;
  };

  const handleRestart = (reject: Reply): boolean => {
    if (state.started) {
      reject?.();
    }

    return state.started;
  };

  session.on('shell', (accept, reject: Reply) => {
    if (!handleRestart(reject)) {
      context.background.run('run an ssh program', () =>
        start(accept, { kind: 'command', command: CONSOLE_SHELL }),
      );
    }
  });

  // OpenSSH runs a command with the user's shell, and /bin/sh is the shell every image with a
  // shell has.
  session.on('exec', (accept, reject: Reply, info) => {
    if (!handleRestart(reject)) {
      context.background.run('run an ssh program', () =>
        start(accept, { kind: 'command', command: info.command }),
      );
    }
  });

  session.on('subsystem', (accept, reject: Reply, info) => {
    if (handleRestart(reject)) {
      return;
    }

    if (info.name !== 'sftp') {
      reject?.();

      return;
    }

    context.background.run('run an ssh program', () => start(accept, { kind: 'sftp' }));
  });
}

function isTerminalSize(size: TerminalSize): boolean {
  return size.cols > 0 && size.rows > 0;
}

type StartOptions = Extract<ProgramStart, { readonly kind: 'sftp' }>['request'];

function buildStart(program: Program, options: StartOptions): ProgramStart {
  return match(program)
    .with({ kind: 'command' }, (run): ProgramStart => ({
      kind: 'program',
      request: { ...options, argv: ['/bin/sh', '-c', run.command] },
    }))
    .with({ kind: 'sftp' }, (): ProgramStart => ({ kind: 'sftp', request: options }))
    .exhaustive();
}

interface OutputOptions extends Pick<GuestChannels, 'getSignalName'> {
  readonly newline: string;
  readonly closed: AbortSignal;
}

// A stream that ends without an exit lost the agent connection, and the agent sends the process
// SIGHUP then, so the client gets HUP.
async function sendOutput(
  channel: ServerChannel,
  stream: ProgramStream,
  options: OutputOptions,
): Promise<void> {
  const closed = options.closed;

  // true once the program has exited
  const sendEvent = (event: ProgramEvent): Promise<boolean> =>
    match(event)
      .with({ type: 'stdout' }, async (output) => {
        await writeToChannel(channel, output.data, closed);

        return false;
      })
      .with({ type: 'stderr' }, async (output) => {
        await writeToChannel(channel.stderr, output.data, closed);

        return false;
      })
      .with({ type: 'exit' }, (exit) => {
        const signalName = exit.signal === 0 ? null : options.getSignalName(exit.signal);

        sendExit(channel, exit.code, signalName);

        channel.end();

        return Promise.resolve(true);
      })
      .with({ type: 'detached' }, () => Promise.resolve(false))
      .exhaustive();

  for await (const event of stream.events()) {
    const hasExited = await sendEvent(event);

    if (hasExited) {
      return;
    }
  }

  // the client is gone, and a write to its ended stderr could emit an error that nothing handles
  if (closed.aborted) {
    return;
  }

  channel.stderr.write(`imp: lost the connection to the imp${options.newline}`);
  channel.exit('HUP', false, 'lost the connection to the imp');
  channel.end();
}

// RFC 4254 section 6.10 lists the signals an SSH exit-signal may name.
const EXIT_SIGNALS = new Set([
  'ABRT',
  'ALRM',
  'FPE',
  'HUP',
  'ILL',
  'INT',
  'KILL',
  'PIPE',
  'QUIT',
  'SEGV',
  'TERM',
  'USR1',
  'USR2',
]);

function sendExit(channel: ServerChannel, code: number, signal: string | null): void {
  const name = signal?.replace(/^SIG/u, '');

  if (name !== undefined && EXIT_SIGNALS.has(name)) {
    channel.exit(name, false, '');
  } else {
    channel.exit(code);
  }
}

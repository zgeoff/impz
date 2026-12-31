import {
  DETACH_REASONS,
  EXEC_CHANNELS,
  EXEC_HIGH_WATER_BYTES,
  EXEC_MAX_STDIN_FRAME_BYTES,
  EXEC_STDIN_WINDOW_BYTES,
  EXEC_STDOUT_WINDOW_BYTES,
  ExecClientMessageSchema,
  decodeExecFrame,
  encodeExecFrame,
} from '@impz/api';
import type {
  DetachReason,
  ExecChannel,
  ExecClientMessage,
  ExecServerMessage,
  SessionOutput,
} from '@impz/api';
import { ignoreRejection, pick, toExactOptional } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { SocketPeer } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { ProgramEvent, ProgramStart, ProgramStream } from '../../services/programs/types';
import type { ClientOpening, CommandChannels, OpenForClient } from './types';

export interface ExecSession {
  readonly handleMessage: (message: unknown) => void;
  readonly handleClose: () => void;
  readonly handleDrain: () => void;
}

const DRAIN_POLL_MS = 100;

type StreamControl = Exclude<ExecClientMessage, { readonly type: 'start' | 'attach' }>;

interface ExecSessionDeps {
  readonly open: OpenForClient;
  readonly channels: CommandChannels;
}

export function createExecSession(peer: SocketPeer, deps: ExecSessionDeps): ExecSession {
  const channels = deps.channels;

  const connection = new AbortController();

  const state: {
    stream: ProgramStream | null;
    starting: boolean;
    closed: boolean;
    pending: unknown[];
    tool: boolean;
    killGrace: boolean;
    log: boolean;
    output: Extract<SessionOutput, { continuity: 'offsets' }> | null;
    sentBytes: number;
  } = {
    stream: null,
    starting: false,
    closed: false,
    pending: [],
    tool: false,
    killGrace: false,
    log: false,
    output: null,
    sentBytes: 0,
  };

  const send = (message: ExecServerMessage): void => {
    peer.sendText(JSON.stringify(message));
  };

  const sendFailure = (error: unknown): void => {
    send({
      type: 'error',
      ...(isRefused(error)
        ? {
            code: error.code,
            message: error.message,
            ...(error.data !== undefined && { data: error.data }),
          }
        : channels.buildGuestFailure(error)),
    });

    peer.close(1011, 'exec failed');
  };

  const readOffset = (): { offset?: number } => {
    const output = state.output;

    return output === null
      ? {}
      : { offset: output.offset + Math.max(0, state.sentBytes - output.prelude) };
  };

  const sendDetached = (reason: DetachReason): void => {
    send({ type: 'detached', reason, ...readOffset() });
  };

  const sendOutput = (channel: ExecChannel, data: Uint8Array): void => {
    if (peer.sendBinary(encodeExecFrame(channel, data))) {
      state.sentBytes += data.byteLength;

      return;
    }

    state.closed = true;
    state.stream?.close();
    peer.close(1011, 'output dropped');
  };

  const sendEvent = (event: ProgramEvent): void => {
    if (event.type === 'detached') {
      sendDetached(readDetachReason(event.reason));

      return;
    }

    if (event.type === 'exit') {
      const signalled = event.signal !== 0;

      send({
        type: 'exit',
        code: signalled ? null : event.code,
        signal: signalled ? channels.getSignalName(event.signal) : null,
        ...readOffset(),
      });

      return;
    }

    const channel = event.type === 'stdout' ? EXEC_CHANNELS.stdout : EXEC_CHANNELS.stderr;

    sendOutput(channel, event.data);
  };

  const drainWaiter: { wake: (() => void) | null } = { wake: null };

  const waitForPeerDrain = async (): Promise<void> => {
    while (!state.closed && peer.readBufferedAmount() > EXEC_HIGH_WATER_BYTES) {
      const drained = Promise.withResolvers<void>();

      drainWaiter.wake = drained.resolve;

      const timer = setTimeout(drained.resolve, DRAIN_POLL_MS);

      await drained.promise;

      clearTimeout(timer);

      drainWaiter.wake = null;
    }
  };

  const isOpen = (): boolean => !state.closed;
  const stdoutWindow = channels.createAckWindow(EXEC_STDOUT_WINDOW_BYTES, isOpen);

  const stdinAcks = channels.createAckSender(isOpen, (bytes) => {
    send({ type: 'stdin_ack', bytes });
  });

  const drainOutput = async (stream: ProgramStream): Promise<void> => {
    try {
      let ended: 'exited' | 'detached' | null = null;

      for await (const event of stream.events()) {
        if (state.closed) {
          break;
        }

        sendEvent(event);

        if (event.type === 'exit' || event.type === 'detached') {
          ended = event.type === 'exit' ? 'exited' : 'detached';
        }

        if (state.tool && event.type === 'stdout') {
          stdoutWindow.countSent(event.data.byteLength);

          await stdoutWindow.waitForRoom();
        }

        await waitForPeerDrain();
      }

      // A stream that ends without an exit or detached frame lost the agent connection, and the
      // agent then keeps a session running and sends a plain exec SIGHUP.
      if (state.closed) {
        return;
      }

      if (ended !== null) {
        peer.close(1000, ended);
      } else if (stream.session === null) {
        sendFailure(new Error('the agent connection closed before the process exited'));
      } else {
        sendDetached('lost');

        peer.close(1000, 'detached');
      }
    } catch (error) {
      sendFailure(error);
    } finally {
      stream.close();
    }
  };

  const runStream = async (opening: ClientOpening): Promise<void> => {
    let stream: Awaited<ReturnType<OpenForClient>>;

    try {
      stream = await deps.open(opening);
    } catch (error) {
      sendFailure(error);

      return;
    }

    if (isRefused(stream)) {
      sendFailure(stream);

      return;
    }

    if (state.closed) {
      stream.close();

      return;
    }

    state.stream = stream;

    const sessionOutput =
      stream.session === null ? null : (stream.output ?? { continuity: 'none' });

    const output = withLogAnswer(sessionOutput, state.log && stream.created);

    state.output = output?.continuity === 'offsets' ? output : null;

    send({
      type: 'started',
      pid: stream.pid,
      ...(stream.session !== null && { session: stream.session, created: stream.created }),
      ...(state.killGrace && { groupKill: stream.groupKill }),
      ...(output !== null && { output }),
    });

    for (const message of state.pending.splice(0)) {
      handleMessage(message);
    }

    await drainOutput(stream);
  };

  const writeStdin = (data: Uint8Array): void => {
    const stream = state.stream;

    if (stream === null) {
      return;
    }

    if (!state.tool) {
      stream.writeStdin(data);

      return;
    }

    const pending = stdinAcks.countReceived(data.byteLength);

    if (
      data.byteLength > EXEC_MAX_STDIN_FRAME_BYTES ||
      pending > EXEC_STDIN_WINDOW_BYTES + EXEC_MAX_STDIN_FRAME_BYTES
    ) {
      sendFailure(new Error('stdin past the window'));

      stream.close();

      return;
    }

    stream.writeStdin(data);
    stdinAcks.sendAcks(() => stream.stdinDrained());
  };

  const handleControl = (message: unknown): void => {
    const parsed = ExecClientMessageSchema.safeParse(message);

    if (!parsed.success) {
      sendFailure(new Error(`bad exec message: ${parsed.error.message}`));

      return;
    }

    match(parsed.data)
      .with({ type: 'start' }, (start) => {
        const isTool = start.tool !== undefined;

        const opening = {
          name: start.name,
          start: buildStart(start),
          wakes: true,
          needsSetUp: start.require?.includes('broker') === true,
        };

        openOnce(opening, () => {
          state.tool = isTool;
          state.killGrace = !isTool && start.killGraceMs !== undefined;
          state.log = start.log === true;
        });
      })
      .with({ type: 'attach' }, (attach) => {
        openOnce({
          name: attach.name,
          start: buildAttach(attach),
          wakes: attach.wake !== false,
          needsSetUp: false,
        });
      })
      .with(
        { type: 'stdout_ack' },
        { type: 'stdin_eof' },
        { type: 'resize' },
        { type: 'signal' },
        sendControl,
      )
      .exhaustive();
  };

  const openOnce = (opening: Omit<ClientOpening, 'signal'>, onAccepted?: () => void): void => {
    if (state.starting) {
      sendFailure(new Error('exec already started'));

      return;
    }

    state.starting = true;
    onAccepted?.();

    ignoreRejection(
      runStream({ ...opening, signal: connection.signal }),
      'runStream sends a failed open to the client',
    );
  };

  const sendControl = (control: StreamControl): void => {
    const stream = state.stream;

    if (stream === null) {
      sendFailure(new Error(`${control.type} before start`));

      return;
    }

    match(control)
      .with({ type: 'stdout_ack' }, (ack) => {
        stdoutWindow.countAcked(ack.bytes);
      })
      .with({ type: 'stdin_eof' }, () => {
        stream.closeStdin();
      })
      .with({ type: 'resize' }, (resize) => {
        stream.resize(resize.cols, resize.rows);
      })
      .with({ type: 'signal' }, (signal) => {
        const signalNumber = channels.findSignalNumber(signal.signal);

        if (signalNumber !== undefined) {
          stream.sendSignal(signalNumber);
        }
      })
      .exhaustive();
  };

  const handleMessage = (message: unknown): void => {
    if (state.starting && state.stream === null && !isStartMessage(message)) {
      state.pending.push(message);

      return;
    }

    if (message instanceof Uint8Array) {
      let frame: ReturnType<typeof decodeExecFrame>;

      try {
        frame = decodeExecFrame(message);
      } catch (error) {
        sendFailure(error);

        return;
      }

      if (frame.channel === EXEC_CHANNELS.stdin) {
        writeStdin(frame.data);
      }

      return;
    }

    handleControl(message);
  };

  return {
    handleMessage,
    handleClose: () => {
      state.closed = true;

      connection.abort();
      state.stream?.close();
      stdoutWindow.stop();
    },
    handleDrain: () => {
      drainWaiter.wake?.();
    },
  };
}

function readDetachReason(reason: string): DetachReason {
  return DETACH_REASONS.find((known) => known === reason) ?? 'lost';
}

function withLogAnswer(output: SessionOutput | null, asked: boolean): SessionOutput | null {
  if (!asked || output?.continuity !== 'offsets' || output.log !== undefined) {
    return output;
  }

  return { ...output, log: { enabled: false } };
}

type StartMessage = Extract<ExecClientMessage, { readonly type: 'start' }>;

function buildStart(control: StartMessage): ProgramStart {
  if (control.tool !== undefined) {
    return { kind: 'copy', request: { argv: [control.tool, ...control.argv], tty: false } };
  }

  return {
    kind: pickKind(control),
    request: {
      argv: control.argv,
      tty: control.tty,
      ...(control.env !== undefined && {
        env: Object.entries(control.env).map(([key, value]) => `${key}=${value}`),
      }),
      ...(control.log === true && { log: true }),
      ...(control.dropSysAdmin === true && { dropSysAdmin: true }),
      ...toExactOptional(
        pick(control, ['cwd', 'session', 'killGraceMs', 'resumeFrom', 'require', 'cols', 'rows']),
      ),
    },
  };
}

function pickKind(control: StartMessage): 'program' | 'session' | 'agent' {
  if (control.outer === true) {
    return 'agent';
  }

  return control.session === undefined ? 'program' : 'session';
}

type AttachMessage = Extract<ExecClientMessage, { readonly type: 'attach' }>;

function buildAttach(control: AttachMessage): ProgramStart {
  return {
    kind: 'attach',
    request: {
      session: control.session,
      ...toExactOptional(pick(control, ['cols', 'rows', 'resumeFrom'])),
    },
  };
}

function isStartMessage(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    (message.type === 'start' || message.type === 'attach')
  );
}

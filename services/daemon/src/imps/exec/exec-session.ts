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
import type { DetachReason, ExecChannel, ExecServerMessage, SessionOutput } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type {
  AgentAttachRequest,
  AgentExecRequest,
  ExecEvent,
  ExecStream,
} from '../../vm/agent-client/exec-stream';
import { buildGuestFailure } from '../../vm/guest-channels/build-guest-failure';
import { createAckSender } from '../../vm/guest-channels/create-ack-sender';
import { createAckWindow } from '../../vm/guest-channels/create-ack-window';
import { TOOL_FEATURES, buildToolRequest } from './build-tool-request';
import { findSignalNumber, getSignalName } from './get-signal-name';

export interface ExecPeer {
  readonly sendText: (text: string) => void;
  readonly sendBinary: (data: Uint8Array) => boolean;
  readonly close: (code?: number, reason?: string) => void;
  readonly readBufferedAmount: () => number;
}

// an exec's stream, with the ID and plain name of the imp it opened in, which the reference the
// caller used may stop naming
export interface OpenedExec extends ExecStream {
  readonly impId: string;
  readonly name: string;
}

// `target` is the imp to open on, such as the one a caller already read and recorded, which the open
// reads again by its ID, so a name that moved to another imp fails as not found. Left out, the open
// reads the imp with no project that holds the name.
export interface ExecBackend {
  readonly openExec: (
    name: string,
    request: AgentExecRequest,
    feature?: AgentFeature,
    target?: Readonly<ImpTarget>,
  ) => Promise<OpenedExec>;
  readonly openAttach: (
    name: string,
    request: AgentAttachRequest,
    target?: Readonly<ImpTarget>,
  ) => Promise<OpenedExec>;
}

export interface ExecSession {
  readonly handleMessage: (message: unknown) => void;
  readonly handleClose: () => void;
  readonly handleDrain: () => void;
}

const DRAIN_POLL_MS = 100;

export function createExecSession(peer: ExecPeer, backend: ExecBackend): ExecSession {
  const connection = new AbortController();

  const state: {
    stream: ExecStream | null;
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
    send(buildErrorMessage(error));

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

  const sendEvent = (event: ExecEvent): void => {
    if (event.type === 'detached') {
      sendDetached(readDetachReason(event.reason));

      return;
    }

    if (event.type === 'exit') {
      const signalled = event.signal !== 0;

      send({
        type: 'exit',
        code: signalled ? null : event.code,
        signal: signalled ? getSignalName(event.signal) : null,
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
  const stdoutWindow = createAckWindow(EXEC_STDOUT_WINDOW_BYTES, isOpen);

  const stdinAcks = createAckSender(isOpen, (bytes) => {
    send({ type: 'stdin_ack', bytes });
  });

  const drainOutput = async (stream: OpenedExec): Promise<void> => {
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

  const runStream = async (open: () => Promise<OpenedExec>): Promise<void> => {
    let stream: OpenedExec;

    try {
      stream = await open();
    } catch (error) {
      sendFailure(error);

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

    const control = parsed.data;

    if (control.type === 'start' || control.type === 'attach') {
      if (state.starting) {
        sendFailure(new Error('exec already started'));

        return;
      }

      state.starting = true;

      const size = {
        ...(control.cols !== undefined && { cols: control.cols }),
        ...(control.rows !== undefined && { rows: control.rows }),
      };

      const target = { kind: 'name', name: control.name, signal: connection.signal } as const;

      if (control.type === 'attach') {
        const request: AgentAttachRequest = {
          session: control.session,
          ...size,
          ...(control.resumeFrom !== undefined && { resumeFrom: control.resumeFrom }),
          ...(control.wake !== undefined && { wake: control.wake }),
        };

        ignoreRejection(
          runStream(() => backend.openAttach(control.name, request, target)),
          'runStream sends a failed open to the client',
        );

        return;
      }

      if (control.tool !== undefined) {
        const request = buildToolRequest(control.tool, control.argv);
        const feature = TOOL_FEATURES[control.tool];

        state.tool = true;

        ignoreRejection(
          runStream(() => backend.openExec(control.name, request, feature, target)),
          'runStream sends a failed open to the client',
        );

        return;
      }

      state.killGrace = control.killGraceMs !== undefined;
      state.log = control.log === true;

      const request: AgentExecRequest = {
        argv: control.argv,
        tty: control.tty,
        ...(control.env !== undefined && {
          env: Object.entries(control.env).map(([key, value]) => `${key}=${value}`),
        }),
        ...(control.cwd !== undefined && { cwd: control.cwd }),
        ...(control.session !== undefined && { session: control.session }),
        ...(control.killGraceMs !== undefined && { killGraceMs: control.killGraceMs }),
        ...(control.resumeFrom !== undefined && { resumeFrom: control.resumeFrom }),
        ...(control.log === true && { log: true }),
        ...(control.outer === true && { outer: true }),
        ...(control.dropSysAdmin === true && { dropSysAdmin: true }),
        ...(control.require !== undefined && { require: control.require }),
        ...size,
      };

      const feature = control.outer === true ? 'outer-exec' : undefined;

      ignoreRejection(
        runStream(() => backend.openExec(control.name, request, feature, target)),
        'runStream sends a failed open to the client',
      );

      return;
    }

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
        const signalNumber = findSignalNumber(signal.signal);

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

function buildErrorMessage(error: unknown): ExecServerMessage {
  return { type: 'error', ...buildGuestFailure(error) };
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

function isStartMessage(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    (message.type === 'start' || message.type === 'attach')
  );
}

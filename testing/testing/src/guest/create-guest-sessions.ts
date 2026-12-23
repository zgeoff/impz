import { randomBytes } from 'node:crypto';
import type { Socket } from 'node:net';
import type { MessageInitShape } from '@bufbuild/protobuf';
import {
  DetachedSchema,
  ErrorResponseSchema,
  ExitSchema,
  FRAME_TYPES,
  OKSchema,
  ResizeSchema,
  StartedSchema,
  decodeMessageFrame,
  encodeFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type {
  AgentFrame,
  ErrorSchema,
  PreviousSchema,
  Request,
  SessionInfoSchema,
} from '@impz/agent-protocol';
import invariant from 'tiny-invariant';
import type { TestExecHandler, TestExecSize } from '../types';
import { createOutputRing } from './create-output-ring';
import type { OutputRing } from './create-output-ring';
import { placeResume } from './place-resume';
import type { OutputPlace } from './place-resume';
import { readTerminalSize } from './read-terminal-size';
import { startGuestProcess } from './start-guest-process';
import type { GuestExit, GuestProcess } from './start-guest-process';

type PreviousInit = MessageInitShape<typeof PreviousSchema>;

export interface GuestSessionsOptions {
  readonly imp: string;
  readonly handler: TestExecHandler | undefined;
  readonly readBootId: () => string;
  readonly allocatePid: () => number;
  readonly reportError: (error: unknown) => void;
}

export interface GuestSessions {
  // answers an exec that names a session, and session.attach, session.tap and session.kill
  readonly open: (socket: Socket, request: Request) => void;

  // each frame impd sends after the request
  readonly readFrame: (socket: Socket, frame: AgentFrame) => void;
  readonly list: () => MessageInitShape<typeof SessionInfoSchema>[];

  // the connections that started or attached to a session, which activity counts as execs
  readonly countAttached: () => number;

  // ends every session with no exit and forgets them all, as a guest that boots has none
  readonly clear: () => void;
}

interface Session {
  readonly name: string;
  readonly argv: readonly string[];
  readonly pid: number;
  readonly generation: string;
  readonly bootId: string;
  readonly isLogged: boolean;
  readonly dropSysAdmin: boolean;
  readonly startedUnixMs: number;
  readonly ring: OutputRing;
  readonly process: GuestProcess;
  readonly taps: Set<Socket>;

  // the offset that a tap has read up to
  tapped: number;
  size: TestExecSize;
  viewer: Socket | null;
  exit: GuestExit | null;
  killTimer: ReturnType<typeof setTimeout> | null;

  // the exit of a logged program whose output no tap has read yet
  heldExit: { readonly exit: GuestExit; readonly timer: ReturnType<typeof setTimeout> } | null;
}

// the limits of agent/internal/feature/session: ring.go's ringSize, manager.go's MaxSessions,
// NamePattern and killGrace
const RING_BYTES = 256 * 1024;
const MAX_SESSIONS = 16;
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const KILL_GRACE_MS = 2000;

// session.go's tapWait and readSize
const TAP_WAIT_MS = 5000;
const READ_BYTES = 32 * 1024;
const SIGHUP = 1;
const SIGKILL = 9;

// The agent's named sessions, after agent/internal/feature/session. A real agent makes the program of
// a logged session wait while more of its output than the ring holds is untapped. The handler here
// can't be made to wait, so the ring keeps those bytes past its size, and the program's exit waits.
export function createGuestSessions(options: Readonly<GuestSessionsOptions>): GuestSessions {
  const sessions = new Map<string, Session>();
  const previous = new Map<string, PreviousInit>();
  const attached = new Set<Socket>();

  const sendNoSession = (socket: Socket, name: string): void => {
    const last = previous.get(name);

    sendError(socket, {
      code: 'NO_SESSION',
      message: `no session "${name}"`,
      data: { bootId: options.readBootId(), ...(last !== undefined && { previous: last }) },
    });
  };

  // a session's record stays under its name, for the last few names that ended
  const recordEnd = (session: Session, exit: GuestExit): void => {
    previous.delete(session.name);

    previous.set(session.name, {
      executionGeneration: session.generation,
      end: session.ring.end(),
      exit,
    });

    const [oldest] = previous.keys();

    if (previous.size > MAX_SESSIONS && oldest !== undefined) {
      previous.delete(oldest);
    }
  };

  const isListed = (session: Session): boolean => sessions.get(session.name) === session;

  const finish = (session: Session, exit: GuestExit): void => {
    if (session.exit !== null) {
      return;
    }

    session.exit = exit;

    clearTimers(session);

    const frame = encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, exit);

    for (const tap of session.taps) {
      writeFrame(tap, frame);
    }

    session.taps.clear();
    session.process.end();

    const viewer = session.viewer;

    session.viewer = null;

    // an exit nobody saw stays with the session for the next attach, unless it was killed
    if (viewer !== null) {
      writeFrame(viewer, frame);

      sessions.delete(session.name);

      recordEnd(session, exit);
    } else if (!isListed(session)) {
      recordEnd(session, exit);
    }
  };

  const finishOnceTapped = (session: Session, exit: GuestExit): void => {
    const untapped = session.isLogged ? session.ring.end() - session.tapped : 0;

    if (untapped + READ_BYTES <= RING_BYTES) {
      finish(session, exit);

      return;
    }

    const timer = setTimeout(() => {
      finish(session, exit);
    }, TAP_WAIT_MS);

    session.heldExit = { exit, timer };
  };

  const writeOutput = (session: Session, bytes: Uint8Array): void => {
    session.ring.write(bytes);

    const frame = encodeFrame(FRAME_TYPES.stdout, bytes);

    if (session.viewer !== null) {
      writeFrame(session.viewer, frame);
    }

    for (const tap of session.taps) {
      writeFrame(tap, frame);
    }

    if (session.taps.size > 0) {
      session.tapped = session.ring.end();
    }

    const keptOffset = session.isLogged ? session.tapped : session.ring.end();

    session.ring.trim(keptOffset);
  };

  const startSession = (name: string, request: Request, handler: TestExecHandler): Session => {
    const held: { session: Session | null } = { session: null };

    const requireHeld = (): Session => {
      invariant(held.session !== null, 'the handler runs once its session exists');

      return held.session;
    };

    const session: Session = {
      name,
      argv: [...request.argv],
      pid: options.allocatePid(),
      generation: randomBytes(16).toString('hex'),
      bootId: options.readBootId(),
      isLogged: request.log === true,
      dropSysAdmin: request.dropSysAdmin === true,
      startedUnixMs: Date.now(),
      ring: createOutputRing(RING_BYTES),
      process: startGuestProcess({
        request,
        imp: options.imp,
        handler,
        killGraceMs: null,
        onOutput: (_channel, bytes) => {
          writeOutput(requireHeld(), bytes);
        },
        onExit: (exit) => {
          finishOnceTapped(requireHeld(), exit);
        },
        onDrop: () => {
          requireHeld().viewer?.destroy();
        },
        onBroken: () => {
          finish(requireHeld(), { code: 1, signal: 0 });
        },
        reportError: options.reportError,
      }),
      taps: new Set(),
      tapped: 0,
      size: readTerminalSize(request),
      viewer: null,
      exit: null,
      killTimer: null,
      heldExit: null,
    };

    held.session = session;

    sessions.set(name, session);

    return session;
  };

  // SIGWINCH reaches a program only for a new size, so an attach of the same size first gives it
  // one row less, as session.go's redraw does
  const redraw = (session: Session, request: Request): void => {
    const cols = request.cols ?? 0;
    const rows = request.rows ?? 0;

    if (cols === 0 || rows === 0 || session.exit !== null) {
      return;
    }

    if (cols === session.size.cols && rows === session.size.rows && rows > 1) {
      session.process.resize({ cols, rows: rows - 1 });
      session.process.resize({ cols, rows });

      return;
    }

    resizeSession(session, { cols, rows });
  };

  const openViewer = (
    socket: Socket,
    session: Session,
    request: Request,
    created: boolean,
  ): void => {
    const place = placeResume(session, request.resumeFrom);

    if ('code' in place) {
      sendError(socket, place);

      return;
    }

    const last = previous.get(session.name);

    session.viewer?.end(
      encodeMessageFrame(FRAME_TYPES.detached, DetachedSchema, { reason: 'taken_over' }),
    );

    attached.add(socket);

    socket.once('close', () => {
      attached.delete(socket);

      if (session.viewer === socket) {
        session.viewer = null;
      }
    });

    sendStart(socket, session, {
      created,
      output: { ...place, ...(last !== undefined && { previous: last }) },
    });

    if (session.exit !== null) {
      writeFrame(socket, encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, session.exit));

      sessions.delete(session.name);

      recordEnd(session, session.exit);

      return;
    }

    session.viewer = socket;

    if (request.resumeFrom === undefined && !created) {
      redraw(session, request);
    } else if (!created) {
      const size = readTerminalSize({ ...session.size, ...pickSize(request) });

      resizeSession(session, size);
    }
  };

  const openStart = (socket: Socket, name: string, request: Request): void => {
    const found = sessions.get(name);

    if (request.tty !== true) {
      sendError(socket, { code: 'BAD_REQUEST', message: 'a session needs a tty' });

      return;
    }

    const isFoundOpen =
      found !== undefined &&
      (found.exit === null || request.resumeFrom?.executionGeneration === found.generation);

    if (isFoundOpen) {
      if (request.dropSysAdmin === true && !found.dropSysAdmin) {
        sendError(socket, {
          code: 'BAD_REQUEST',
          message: `session "${name}" runs with CAP_SYS_ADMIN`,
        });

        return;
      }

      openViewer(socket, found, request, false);

      return;
    }

    if (found === undefined && sessions.size >= MAX_SESSIONS) {
      sendError(socket, {
        code: 'SESSION_LIMIT',
        message: `this imp already has ${String(MAX_SESSIONS)} sessions`,
      });

      return;
    }

    if (options.handler === undefined) {
      sendError(socket, {
        code: 'EXEC_FAILED',
        message: 'the test impd runs no command; pass guest.exec to startTestImpd',
      });

      return;
    }

    if (found !== undefined && found.exit !== null) {
      recordEnd(found, found.exit);
    }

    openViewer(socket, startSession(name, request, options.handler), request, true);
  };

  const openTap = (socket: Socket, session: Session, request: Request): void => {
    if (!session.isLogged) {
      sendError(socket, {
        code: 'BAD_REQUEST',
        message: `session "${session.name}" keeps no log`,
      });

      return;
    }

    const place = placeResume(session, request.resumeFrom);

    if ('code' in place) {
      sendError(socket, place);

      return;
    }

    sendStart(socket, session, { created: false, output: place });

    session.tapped = session.ring.end();

    session.ring.trim(session.tapped);

    if (session.exit !== null) {
      writeFrame(socket, encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, session.exit));

      return;
    }

    session.taps.add(socket);

    socket.once('close', () => {
      session.taps.delete(socket);
    });

    if (session.heldExit !== null) {
      finish(session, session.heldExit.exit);
    }
  };

  const killSession = (socket: Socket, session: Session): void => {
    sessions.delete(session.name);

    if (session.exit !== null) {
      recordEnd(session, session.exit);
    } else if (session.heldExit !== null) {
      finish(session, session.heldExit.exit);
    } else if (session.process.signal(SIGHUP)) {
      session.killTimer = setTimeout(() => {
        finish(session, buildSignalExit(SIGKILL));
      }, KILL_GRACE_MS);
    } else {
      // SIGHUP ends a program that handles no signal
      finish(session, buildSignalExit(SIGHUP));
    }

    socket.end(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
  };

  return {
    open: (socket, request) => {
      const name = request.session ?? '';

      if (request.op !== 'session.kill' && !NAME_PATTERN.test(name)) {
        sendError(socket, { code: 'BAD_REQUEST', message: `bad session name "${name}"` });

        return;
      }

      if (request.op === 'exec') {
        openStart(socket, name, request);

        return;
      }

      const session = sessions.get(name);

      if (session === undefined) {
        sendNoSession(socket, name);
      } else if (request.op === 'session.attach') {
        openViewer(socket, session, request, false);
      } else if (request.op === 'session.tap') {
        openTap(socket, session, request);
      } else {
        killSession(socket, session);
      }
    },
    readFrame: (socket, frame) => {
      // a viewer that another took the place of no longer types into the session
      const session = [...sessions.values()].find((candidate) => candidate.viewer === socket);

      if (session === undefined) {
        return;
      }

      if (frame.type !== FRAME_TYPES.resize) {
        session.process.readFrame(frame);

        return;
      }

      const size = decodeMessageFrame(ResizeSchema, frame);

      if (size.cols > 0 && size.rows > 0) {
        resizeSession(session, { cols: size.cols, rows: size.rows });
      }
    },
    list: () =>
      [...sessions.values()]
        .toSorted((left, right) => (left.name < right.name ? -1 : 1))
        .map((session) => buildInfo(session)),
    countAttached: () => attached.size,
    clear: () => {
      const running = [...sessions.values()];

      sessions.clear();
      previous.clear();

      for (const session of running) {
        clearTimers(session);

        session.process.end();
      }
    },
  };
}

type AgentErrorInit = MessageInitShape<typeof ErrorSchema>;

function sendError(socket: Socket, error: AgentErrorInit): void {
  socket.end(encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, { error }));
}

function clearTimers(session: Session): void {
  if (session.killTimer !== null) {
    clearTimeout(session.killTimer);
  }

  if (session.heldExit !== null) {
    clearTimeout(session.heldExit.timer);
  }
}

function writeFrame(socket: Socket, frame: Uint8Array): void {
  if (socket.writable) {
    socket.write(frame);
  }
}

function resizeSession(session: Session, size: TestExecSize): void {
  if (size.cols === session.size.cols && size.rows === session.size.rows) {
    return;
  }

  session.size = size;

  session.process.resize(size);
}

function sendStart(
  socket: Socket,
  session: Session,
  start: Readonly<{ created: boolean; output: OutputPlace }>,
): void {
  writeFrame(
    socket,
    encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
      pid: session.pid,
      session: session.name,
      ...(start.created && { created: true }),
      output: start.output,
    }),
  );

  const replay = session.ring.readFrom(start.output.offset);

  if (replay.byteLength > 0) {
    writeFrame(socket, encodeFrame(FRAME_TYPES.stdout, replay));
  }
}

function pickSize(request: Request): Partial<TestExecSize> {
  const cols = request.cols ?? 0;
  const rows = request.rows ?? 0;

  return cols === 0 || rows === 0 ? {} : { cols, rows };
}

function buildSignalExit(signal: number): GuestExit {
  return { code: 128 + signal, signal };
}

function buildInfo(session: Session): MessageInitShape<typeof SessionInfoSchema> {
  return {
    name: session.name,
    pid: session.pid,
    argv: [...session.argv],
    state: session.exit === null ? 'running' : 'exited',
    attached: session.viewer !== null,
    cols: session.size.cols,
    rows: session.size.rows,
    startedUnixMs: session.startedUnixMs,
    ...(session.exit !== null && { exit: session.exit }),
    executionGeneration: session.generation,
    bootId: session.bootId,
    end: session.ring.end(),
    ...(session.isLogged && { log: true }),
  };
}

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
import type { AgentFrame, ErrorSchema, Request, SessionInfoSchema } from '@impz/agent-protocol';
import invariant from 'tiny-invariant';
import type { TestExecHandler, TestExecSize } from '../types';
import { buildSessionInfo } from './build-session-info';
import { createOutputRing } from './create-output-ring';
import { createSessionRecords } from './create-session-records';
import { placeResume } from './place-resume';
import type { OutputPlace } from './place-resume';
import { readTerminalSize } from './read-terminal-size';
import { startGuestProcess } from './start-guest-process';
import type { GuestExit } from './start-guest-process';
import type { Session, SessionViewer } from './types';
import { writeFrame } from './write-frame';

export interface GuestSessionsOptions {
  readonly imp: string;
  readonly handler: TestExecHandler | undefined;
  readonly readBootId: () => string;
  readonly allocatePid: () => number;
  readonly reportError: (error: unknown) => void;

  // an agent from before the output offsets tells no client its place in the output
  readonly lacksOffsets?: boolean | undefined;
}

export interface GuestSessions {
  // answers an exec that names a session, and requests to attach, tap or kill a session
  readonly open: (socket: Socket, request: Request) => void;

  // each frame impd sends after the request
  readonly readFrame: (socket: Socket, frame: AgentFrame) => void;
  readonly list: () => MessageInitShape<typeof SessionInfoSchema>[];

  // the connections that started or attached to a session, which activity counts as execs
  readonly countAttached: () => number;

  // ends every session with no exit and forgets them all, as a guest that boots has none
  readonly clear: () => void;
}

// the limits of agent/internal/feature/session: ring.go's ringSize, manager.go's MaxSessions,
// NamePattern and killGrace
const RING_BYTES = 256 * 1024;
const MAX_SESSIONS = 16;
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const KILL_GRACE_MS = 2000;

// viewer.go's maxQueued: a client this far behind the output is detached
const MAX_QUEUED_BYTES = 2 * 1024 * 1024;

// session.go's tapWait
const TAP_WAIT_MS = 5000;
const SIGHUP = 1;
const SIGKILL = 9;

// The agent's named sessions, after agent/internal/feature/session. A real agent holds back a logged
// program whose output no tap reads. No handler can be held back, so for that long the ring keeps
// its bytes past the limit, and its exit waits.
export function createGuestSessions(options: Readonly<GuestSessionsOptions>): GuestSessions {
  const sessions = new Map<string, Session>();

  const records = createSessionRecords(MAX_SESSIONS);

  const attached = new Set<Socket>();

  // every session whose program runs, a killed one that is no longer listed among them
  const running = new Set<Session>();

  const state = { nextSeq: 0 };

  const sendNoSession = (socket: Socket, name: string): void => {
    const last = records.read(name);

    sendError(socket, {
      code: 'NO_SESSION',
      message: `no session "${name}"`,
      data: { bootId: options.readBootId(), ...(last !== undefined && { previous: last }) },
    });
  };

  const isListed = (session: Session): boolean => sessions.get(session.name) === session;

  // a client has the exit, so the session goes, and a newer one of its name stays
  const retire = (session: Session, exit: GuestExit): void => {
    if (isListed(session)) {
      sessions.delete(session.name);
    }

    records.write(session, exit);
  };

  const finish = (session: Session, exit: GuestExit): void => {
    if (session.exit !== null) {
      return;
    }

    session.exit = exit;

    running.delete(session);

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
      writeFrame(viewer.socket, frame, () => {
        retire(session, exit);
      });
    }

    if (!isListed(session)) {
      records.write(session, exit);
    }
  };

  const endTapWait = (session: Session): void => {
    session.tapTimer = null;
    session.isTapless = true;

    trimRing(session);

    if (session.heldExit !== null) {
      finish(session, session.heldExit);
    }
  };

  const finishOnceTapped = (session: Session, exit: GuestExit): void => {
    if (isHeldForTap(session)) {
      session.heldExit = exit;
    } else {
      finish(session, exit);
    }
  };

  const writeOutput = (session: Session, bytes: Uint8Array): void => {
    session.ring.write(bytes);

    const frame = encodeFrame(FRAME_TYPES.stdout, bytes);
    const viewer = session.viewer;

    if (viewer !== null && viewer.queuedBytes + bytes.byteLength > MAX_QUEUED_BYTES) {
      session.viewer = null;

      sendDetached(viewer, 'slow');
    } else if (viewer !== null) {
      viewer.queuedBytes += bytes.byteLength;

      writeFrame(viewer.socket, frame, () => {
        viewer.queuedBytes -= bytes.byteLength;
      });
    }

    for (const tap of session.taps) {
      writeFrame(tap, frame);
    }

    if (session.taps.size > 0) {
      session.tapped = session.ring.end();
    }

    trimRing(session);

    if (isHeldForTap(session)) {
      session.tapTimer ??= setTimeout(() => {
        endTapWait(session);
      }, TAP_WAIT_MS);
    }
  };

  const startSession = (name: string, request: Request, handler: TestExecHandler): Session => {
    const held: { session: Session | null } = { session: null };

    state.nextSeq += 1;

    const requireHeld = (): Session => {
      invariant(held.session !== null, 'the handler runs once its session exists');

      return held.session;
    };

    const session: Session = {
      name,
      seq: state.nextSeq,
      argv: [...request.argv],
      pid: options.allocatePid(),
      generation: randomBytes(16).toString('hex'),
      bootId: options.readBootId(),
      isLogged: request.log === true && options.lacksOffsets !== true,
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
          requireHeld().viewer?.socket.destroy();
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
      tapTimer: null,
      isTapless: false,
      heldExit: null,
    };

    held.session = session;

    sessions.set(name, session);
    running.add(session);

    return session;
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

    const last = records.read(session.name);

    if (session.viewer !== null) {
      sendDetached(session.viewer, 'taken_over');
    }

    attached.add(socket);

    socket.once('close', () => {
      attached.delete(socket);

      if (session.viewer?.socket === socket) {
        session.viewer = null;
      }
    });

    sendStart(socket, session, {
      created,
      output: { ...place, ...(last !== undefined && { previous: last }) },
      lacksOffsets: options.lacksOffsets === true,
    });

    if (session.exit !== null) {
      const exit = session.exit;

      writeFrame(socket, encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, exit), () => {
        retire(session, exit);
      });

      return;
    }

    session.viewer = { socket, queuedBytes: 0 };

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
      records.write(found, found.exit);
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

    sendStart(socket, session, { created: false, output: place, lacksOffsets: false });

    session.tapped = session.ring.end();
    session.isTapless = false;

    clearTapTimer(session);
    trimRing(session);

    if (session.exit !== null) {
      writeFrame(socket, encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, session.exit));

      return;
    }

    session.taps.add(socket);

    socket.once('close', () => {
      session.taps.delete(socket);
    });

    if (session.heldExit !== null) {
      finish(session, session.heldExit);
    }
  };

  const killSession = (socket: Socket, session: Session): void => {
    sessions.delete(session.name);

    if (session.exit !== null) {
      records.write(session, session.exit);
    } else if (session.heldExit !== null) {
      finish(session, session.heldExit);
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
      } else if (
        request.op === 'session.attach-checked' &&
        request.expectedExecutionGeneration !== session.generation
      ) {
        sendError(socket, { code: 'SESSION_CHANGED', message: `session "${name}" changed` });
      } else if (request.op === 'session.attach' || request.op === 'session.attach-checked') {
        openViewer(socket, session, request, false);
      } else if (request.op === 'session.tap') {
        openTap(socket, session, request);
      } else {
        killSession(socket, session);
      }
    },
    readFrame: (socket, frame) => {
      // a viewer that another took the place of no longer types into the session
      const session = [...sessions.values()].find(
        (candidate) => candidate.viewer?.socket === socket,
      );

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
        .map((session) => buildSessionInfo(session)),
    countAttached: () => attached.size,
    clear: () => {
      const ended = [...running];

      sessions.clear();
      records.clear();
      running.clear();

      for (const session of ended) {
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

  clearTapTimer(session);
}

function clearTapTimer(session: Session): void {
  if (session.tapTimer !== null) {
    clearTimeout(session.tapTimer);
  }

  session.tapTimer = null;
}

function trimRing(session: Session): void {
  const keptOffset = isHeldForTap(session) ? session.tapped : session.ring.end();

  session.ring.trim(keptOffset);
}

// session.go's readSize
const READ_BYTES = 32 * 1024;

function isHeldForTap(session: Session): boolean {
  return (
    session.isLogged &&
    !session.isTapless &&
    session.ring.end() - session.tapped + READ_BYTES > RING_BYTES
  );
}

function sendDetached(viewer: SessionViewer, reason: 'slow' | 'taken_over'): void {
  viewer.socket.end(encodeMessageFrame(FRAME_TYPES.detached, DetachedSchema, { reason }));
}

function sendStart(
  socket: Socket,
  session: Session,
  start: Readonly<{ created: boolean; output: OutputPlace; lacksOffsets: boolean }>,
): void {
  writeFrame(
    socket,
    encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
      pid: session.pid,
      session: session.name,
      ...(start.created && { created: true }),
      ...(!start.lacksOffsets && { output: start.output }),
    }),
  );

  const replay = session.ring.readFrom(start.output.offset);

  if (replay.byteLength > 0) {
    writeFrame(socket, encodeFrame(FRAME_TYPES.stdout, replay));
  }
}

// SIGWINCH reaches a program only for a new size, so an attach of the same size first gives it one
// row less, as session.go's redraw does
function redraw(session: Session, request: Request): void {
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
}

function resizeSession(session: Session, size: TestExecSize): void {
  if (size.cols === session.size.cols && size.rows === session.size.rows) {
    return;
  }

  session.size = size;

  session.process.resize(size);
}

function pickSize(request: Request): Partial<TestExecSize> {
  const cols = request.cols ?? 0;
  const rows = request.rows ?? 0;

  return cols === 0 || rows === 0 ? {} : { cols, rows };
}

function buildSignalExit(signal: number): GuestExit {
  return { code: 128 + signal, signal };
}

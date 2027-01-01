import type { Socket } from 'node:net';
import type { MessageInitShape } from '@bufbuild/protobuf';
import {
  ActivitySchema,
  ErrorResponseSchema,
  FRAME_TYPES,
  OKSchema,
  PingSchema,
  RequestSchema,
  decodeMessageFrame,
  encodeJsonFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type {
  AgentErrorCode,
  AgentFrame,
  InnerStatusSchema,
  Request,
  SessionInfoSchema,
} from '@impz/agent-protocol';
import type { StubVmStart } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import type { StubAgentHandler } from '@impz/testing/stand-in/vm/start-stub-agent';
import { isOneOf } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { TestDialHandler, TestExecHandler, TestGuest } from '../types';
import { createGuestControl } from './create-guest-control';
import { createGuestFiles } from './create-guest-files';
import { createGuestServices } from './create-guest-services';
import type { GuestServicesSnapshot } from './create-guest-services';
import { createGuestSessions } from './create-guest-sessions';
import type { GuestSessions } from './create-guest-sessions';
import { createRelayGuest } from './create-relay-guest';
import type { RelayGuest } from './create-relay-guest';
import { GUEST_OPERATIONS } from './guest-operations';
import { startGuestDial } from './start-guest-dial';
import { startGuestExec } from './start-guest-exec';
import type { GuestExec } from './start-guest-exec';

export interface TestGuestsOptions {
  readonly onRequest?: ((request: Request, frame: AgentFrame) => void) | undefined;

  // answers a request in place of the guest, such as with a fault; false leaves it to the guest
  readonly answerFirst?: (socket: Socket, request: Request) => boolean;
  readonly readInner?: () => MessageInitShape<typeof InnerStatusSchema> | undefined;

  // the guest waits in a boot template, and serves once it is claimed
  readonly isParked?: boolean;

  // an agent from before the output offsets, which has no offset fields, no session.tap and no
  // session.attach-checked, and keeps no log
  readonly lacksOffsets?: boolean | undefined;

  // an agent from before the kill grace ignores it
  readonly lacksKillGrace?: boolean | undefined;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;

  // the name of the imp that takes a guest; null for a VM that takes none, such as a builder
  readonly readImpName: (impId: string) => Promise<string | null>;
  readonly exec?: TestExecHandler | undefined;
  readonly dial?: TestDialHandler | undefined;
  readonly readAgentVersion: () => string;
}

export interface TestGuests {
  // starts the imp's guest on the socket of its new VM
  readonly startOnVm: (vm: StubVmStart) => Promise<void>;

  // ends every connection to the imp's guest, as its VM's end does; a guest paused by then sleeps,
  // and any other loses its sessions
  readonly endOnVm: (impId: string, isPaused: boolean) => void;
  readonly findFile: (impId: string, path: string) => Uint8Array | undefined;
  readonly listSessions: (impId: string) => MessageInitShape<typeof SessionInfoSchema>[];
  readonly readGuest: (impId: string) => TestGuest;
  readonly snapshotServices: (impId: string) => GuestServicesSnapshot | undefined;
  readonly restoreServices: (impId: string, snapshot: GuestServicesSnapshot | undefined) => void;
  readonly removeGuest: (impId: string) => void;
  readonly discardSleep: (impId: string) => void;
  readonly stop: () => void;

  // fails with what the exec handler threw, each error once
  readonly throwErrors: () => void;
}

interface Guest {
  readonly control: ReturnType<typeof createGuestControl>;
  readonly files: ReturnType<typeof createGuestFiles>;
  readonly services: ReturnType<typeof createGuestServices>;
  readonly relay: RelayGuest;
  readonly sessions: GuestSessions;
  readonly sockets: Set<Socket>;
  readonly execs: Map<Socket, GuestExec>;

  // what reads each frame after a connection's request
  readonly readers: Map<Socket, (frame: AgentFrame) => void>;
  readonly vm: {
    readBootId: () => string | undefined;
    startedAtMs: number;
    isParked: boolean;
    bootSteps: readonly { readonly name: string; readonly ms: number }[];
  };
  server: { readonly close: () => void } | null;
}

export function createTestGuests(
  stack: Readonly<AsyncDisposableStack>,
  options: Readonly<TestGuestsOptions>,
): TestGuests {
  const guests = new Map<string, Guest>();
  const pending = new Map<string, GuestServicesSnapshot>();

  const errors: unknown[] = [];
  const state = { stopped: false, areErrorsTaken: false, nextPid: 100 };

  // A handler can still be cleaning up when `stop` resolves. What it throws then has no caller left
  // to reject, so it goes to the test runner as an uncaught error.
  const reportError = (error: unknown): void => {
    if (state.areErrorsTaken) {
      queueMicrotask(() => {
        throw error;
      });
    } else {
      errors.push(error);
    }
  };

  const allocatePid = (): number => {
    state.nextPid += 1;

    return state.nextPid;
  };

  const createGuest = (imp: string): Guest => {
    const vm: Guest['vm'] = {
      readBootId: () => {},
      startedAtMs: options.clock.now(),
      isParked: options.isParked === true,
      bootSteps: [],
    };

    const guest: Guest = {
      files: createGuestFiles(),
      control: createGuestControl({
        readClock: options.clock.now,
        endOldBoot: (except) => {
          closeConnections(guest, except);

          guest.sessions.clear();
        },
      }),
      services: createGuestServices({
        imp,
        handler: options.exec,
        allocatePid,
        reportError,
        clock: options.clock,
      }),
      relay: createRelayGuest(),
      sessions: createGuestSessions({
        imp,
        handler: options.exec,
        readBootId: () => vm.readBootId() ?? '',
        allocatePid,
        reportError,
        lacksOffsets: options.lacksOffsets,
      }),
      sockets: new Set<Socket>(),
      execs: new Map<Socket, GuestExec>(),
      readers: new Map(),
      vm,
      server: null,
    };

    return guest;
  };

  const closeConnections = (guest: Guest, except?: Socket): void => {
    for (const exec of guest.execs.values()) {
      exec.end();
    }

    for (const socket of guest.sockets) {
      if (socket !== except) {
        socket.destroy();
      }
    }
  };

  const closeGuest = (guest: Guest): void => {
    guest.server?.close();
    guest.server = null;

    closeConnections(guest);
  };

  const endGuest = (guest: Guest): void => {
    closeGuest(guest);

    guest.sessions.clear();
    guest.files.clear();
    guest.services.stop();
  };

  const startExec = (guest: Guest, imp: string, socket: Socket, request: Request): void => {
    if (options.exec === undefined) {
      sendRefusal(
        socket,
        'EXEC_FAILED',
        'the test impd runs no command; pass guest.exec to startTestImpd',
      );

      return;
    }

    const exec = startGuestExec({
      socket,
      request,
      imp,
      pid: allocatePid(),
      handler: options.exec,
      lacksKillGrace: options.lacksKillGrace === true,
      reportError,
    });

    guest.execs.set(socket, exec);
    guest.readers.set(socket, exec.readFrame);
  };

  const openSession = (guest: Guest, socket: Socket, request: Request): void => {
    guest.readers.set(socket, (frame) => {
      guest.sessions.readFrame(socket, frame);
    });

    guest.sessions.open(socket, request);
  };

  const createAgent =
    (guest: Guest, imp: string): StubAgentHandler =>
    (socket, first, frames) => {
      if (frames.length > 1) {
        const readFrame = guest.readers.get(socket);

        if (readFrame === undefined) {
          guest.relay.readFrame(socket, first, frames);
        } else {
          readFrame(frames.at(-1) ?? first);
        }

        return;
      }

      guest.sockets.add(socket);
      socket.on('error', () => {});

      socket.once('close', () => {
        guest.sockets.delete(socket);
        guest.execs.delete(socket);
        guest.readers.delete(socket);
      });

      const request = decodeMessageFrame(RequestSchema, first);

      options.onRequest?.(request, first);

      if (options.answerFirst?.(socket, request) === true) {
        return;
      }

      if (guest.vm.isParked && request.op !== 'ping') {
        claimGuest(guest, socket, request);

        return;
      }

      const isTooNew =
        options.lacksOffsets === true &&
        (request.op === 'session.tap' || request.op === 'session.attach-checked');

      if (isTooNew || !isOneOf(request.op, GUEST_OPERATIONS)) {
        sendRefusal(socket, 'UNKNOWN_OP', `the test guest has no op ${request.op}`);

        return;
      }

      match(request.op)
        .with('exec', () => {
          if (request.session === undefined) {
            startExec(guest, imp, socket, request);
          } else {
            openSession(guest, socket, request);
          }
        })
        .with('session.attach', 'session.attach-checked', 'session.kill', 'session.tap', () => {
          openSession(guest, socket, request);
        })
        .with('dial', () => {
          const dial = startGuestDial({ socket, request, imp, handler: options.dial });

          guest.readers.set(socket, dial.readFrame);
        })
        .with('ping', () => {
          const uptimeMs = Math.max(0, options.clock.now() - guest.vm.startedAtMs);

          socket.end(
            encodeMessageFrame(FRAME_TYPES.response, PingSchema, {
              ok: true,
              version: options.readAgentVersion(),
              uptimeMs,

              // a parked guest has started no container, and the host reads no boot ID from it
              ...(guest.vm.isParked
                ? { stage: 'template' }
                : {
                    inner: options.readInner?.() ?? { up: true, restarts: 0 },
                    bootId: guest.vm.readBootId(),
                    bootSteps: [...guest.vm.bootSteps],
                  }),
            }),
          );
        })
        .with('activity', () => {
          if (options.lacksOffsets === true) {
            sendOldActivity(
              socket,
              guest.execs.size + guest.sessions.countAttached(),
              guest.sessions.list(),
            );

            return;
          }

          socket.end(
            encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, {
              tcpEstablished: 0,
              execSessions: guest.execs.size + guest.sessions.countAttached(),
              load1: 0,
              sessions: guest.sessions.list(),
            }),
          );
        })
        .with('exec.outer', () => {
          if (request.session !== undefined && request.session !== '') {
            sendRefusal(socket, 'BAD_REQUEST', 'an outer exec takes no session');
          } else if (
            request.user !== undefined &&
            request.user !== '' &&
            request.user !== 'root' &&
            request.user !== '0'
          ) {
            sendRefusal(socket, 'BAD_REQUEST', 'an outer exec runs as root');
          } else {
            startExec(guest, imp, socket, request);
          }
        })
        .with('files.write', 'files.remove', () => {
          guest.files.handleRequest(socket, request);
        })
        .with(
          'services.list',
          'services.add',
          'services.add-checked',
          'services.remove',
          'services.remove-checked',
          'services.logs',
          'services.restart',
          'services.restart-checked',
          'services.prepare',
          'services.reconcile',
          () => {
            guest.services.handleRequest(socket, request);
          },
        )
        .with('freeze', 'thaw', 'resumed', 'grow', 'shutdown', 'claim', 'reidentify', () => {
          guest.control.handleRequest(socket, request);
        })
        .with('listen', 'agent.listen', 'agent.accept', () => {
          guest.relay.readFrame(socket, first, frames);
        })
        .exhaustive();
    };

  const stop = (): void => {
    state.stopped = true;

    for (const guest of guests.values()) {
      endGuest(guest);
    }

    guests.clear();
    pending.clear();
  };

  return {
    startOnVm: async (vm) => {
      const imp = await options.readImpName(vm.impId);

      if (imp === null || state.stopped) {
        return;
      }

      const existing = guests.get(vm.impId);
      const guest = existing ?? createGuest(imp);

      guests.set(vm.impId, guest);

      if (existing === undefined) {
        guest.services.restore(pending.get(vm.impId));
        pending.delete(vm.impId);
      }

      if (vm.purpose === 'wake' && existing !== undefined) {
        closeGuest(guest);

        guest.services.wake();
      } else {
        endGuest(guest);

        guest.services.start();

        guest.vm.startedAtMs = options.clock.now();
        guest.vm.bootSteps = [];
      }

      guest.vm.readBootId = vm.readBootId;

      guest.control.startOnVm(vm);

      guest.server = await startStubAgent(vm.vsockSocket, createAgent(guest, imp), { stack });
    },
    endOnVm: (impId, isPaused) => {
      const guest = guests.get(impId);

      if (guest === undefined) {
        return;
      }

      if (isPaused) {
        guest.services.sleep();

        closeGuest(guest);
      } else {
        endGuest(guest);
      }
    },
    discardSleep: (impId) => {
      const guest = guests.get(impId);

      if (guest?.server === null) {
        endGuest(guest);
      }
    },
    snapshotServices: (impId) => guests.get(impId)?.services.snapshot() ?? pending.get(impId),
    restoreServices: (impId, snapshot) => {
      const guest = guests.get(impId);

      if (guest !== undefined) {
        endGuest(guest);

        guest.services.restore(snapshot);
      } else if (snapshot === undefined) {
        pending.delete(impId);
      } else {
        pending.set(impId, snapshot);
      }
    },
    removeGuest: (impId) => {
      const guest = guests.get(impId);

      if (guest !== undefined) {
        endGuest(guest);

        guests.delete(impId);
      }

      pending.delete(impId);
    },
    listSessions: (impId) => guests.get(impId)?.sessions.list() ?? [],
    findFile: (impId, path) => {
      const guest = guests.get(impId);

      invariant(guest !== undefined);

      return guest.files.findFile(path);
    },
    readGuest: (impId) => {
      const guest = guests.get(impId);

      invariant(guest !== undefined, `imp ${impId} has had no VM, so it has no guest`);

      return guest.relay.guest;
    },
    stop,
    throwErrors: () => {
      state.areErrorsTaken = true;

      const thrown = errors.splice(0);

      if (thrown.length > 1) {
        throw new AggregateError(thrown, 'the exec handler threw more than once');
      }

      if (thrown.length === 1) {
        throw thrown[0];
      }
    },
  };
}

function sendRefusal(socket: Socket, code: AgentErrorCode, message: string): void {
  socket.end(
    encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, { error: { code, message } }),
  );
}

// claim.go's AddEntropy
const SEED_BYTES = 32;

// agent/internal/feature/claim/claim.go's serveParked
function claimGuest(guest: Guest, socket: Socket, request: Request): void {
  if (request.op !== 'claim') {
    sendRefusal(socket, 'UNKNOWN_OP', 'the guest is a boot template waiting for claim');

    return;
  }

  if (request.claim === undefined || request.claim.hostname === '' || request.claim.ip === '') {
    sendRefusal(socket, 'BAD_REQUEST', 'claim needs a hostname and an ip');

    return;
  }

  const seedBytes = request.claim.seed.byteLength;

  if (seedBytes < SEED_BYTES) {
    sendRefusal(
      socket,
      'INTERNAL',
      `entropy: a seed of ${String(seedBytes)} bytes; want at least ${String(SEED_BYTES)}`,
    );

    return;
  }

  guest.vm.isParked = false;

  guest.vm.bootSteps = [
    { name: 'claim', ms: 3 },
    { name: 'mount', ms: 40 },
    { name: 'ready', ms: 2 },
  ];

  socket.end(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
}

// The schema's encoder always writes the offset fields, so this answer is plain JSON.
function sendOldActivity(
  socket: Socket,
  execSessions: number,
  sessions: readonly MessageInitShape<typeof SessionInfoSchema>[],
): void {
  socket.end(
    encodeJsonFrame(FRAME_TYPES.response, {
      tcp_established: 0,
      exec_sessions: execSessions,
      load1: 0,
      sessions: sessions.map((session) => ({
        name: session.name ?? '',
        pid: session.pid ?? 0,
        argv: session.argv ?? [],
        state: session.state ?? '',
        attached: session.attached ?? false,
        cols: session.cols ?? 0,
        rows: session.rows ?? 0,
        started_unix_ms: session.startedUnixMs ?? 0,
        ...(session.exit !== undefined && {
          exit: { code: session.exit.code ?? 0, signal: session.exit.signal ?? 0 },
        }),
      })),
    }),
  );
}

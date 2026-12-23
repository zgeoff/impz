import type { Socket } from 'node:net';
import {
  ActivitySchema,
  ErrorResponseSchema,
  FRAME_TYPES,
  PingSchema,
  RequestSchema,
  decodeMessageFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { AgentErrorCode, AgentFrame, Request } from '@impz/agent-protocol';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import type { StubAgentHandler } from '@impz/testing/stand-in/vm/start-stub-agent';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { TestDialHandler, TestExecHandler, TestGuest } from '../types';
import { createGuestSessions } from './create-guest-sessions';
import type { GuestSessions } from './create-guest-sessions';
import { createRelayGuest } from './create-relay-guest';
import type { RelayGuest } from './create-relay-guest';
import { startGuestDial } from './start-guest-dial';
import { startGuestExec } from './start-guest-exec';
import type { GuestExec } from './start-guest-exec';

interface GuestVm {
  readonly impId: string;
  readonly vsockSocket: string;

  // a wake loads the memory of the guest that slept; a boot and a restore start a new one
  readonly purpose: 'boot' | 'wake' | 'restore';

  // the boot ID that impd reads from the VM, known once impd has waited for the guest
  readonly readBootId: () => string | undefined;
}

export interface TestGuestsOptions {
  // the name of the imp that takes a guest; null for a VM that takes none, such as a builder
  readonly readImpName: (impId: string) => Promise<string | null>;
  readonly exec?: TestExecHandler | undefined;
  readonly dial?: TestDialHandler | undefined;
  readonly readAgentVersion: () => string;
}

export interface TestGuests {
  // starts the imp's guest on the socket of its new VM
  readonly startOnVm: (vm: GuestVm) => Promise<void>;

  // ends every connection to the imp's guest, as its VM's end does; a guest paused by then sleeps,
  // and any other loses its sessions
  readonly endOnVm: (impId: string, isPaused: boolean) => void;
  readonly readGuest: (impId: string) => TestGuest;
  readonly stop: () => void;

  // fails with what the exec handler threw, each error once
  readonly throwErrors: () => void;
}

interface Guest {
  readonly relay: RelayGuest;
  readonly sessions: GuestSessions;
  readonly sockets: Set<Socket>;
  readonly execs: Map<Socket, GuestExec>;

  // what reads each frame after a connection's request
  readonly readers: Map<Socket, (frame: AgentFrame) => void>;
  readonly vm: { readBootId: () => string | undefined; startedAtMs: number };
  server: { readonly close: () => void } | null;
}

export function createTestGuests(
  stack: Readonly<AsyncDisposableStack>,
  options: Readonly<TestGuestsOptions>,
): TestGuests {
  const guests = new Map<string, Guest>();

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
    const vm: Guest['vm'] = { readBootId: () => {}, startedAtMs: Date.now() };

    return {
      relay: createRelayGuest(),
      sessions: createGuestSessions({
        imp,
        handler: options.exec,
        readBootId: () => vm.readBootId() ?? '',
        allocatePid,
        reportError,
      }),
      sockets: new Set<Socket>(),
      execs: new Map<Socket, GuestExec>(),
      readers: new Map(),
      vm,
      server: null,
    };
  };

  const closeGuest = (guest: Guest): void => {
    guest.server?.close();
    guest.server = null;

    for (const exec of guest.execs.values()) {
      exec.end();
    }

    for (const socket of guest.sockets) {
      socket.destroy();
    }
  };

  const endGuest = (guest: Guest): void => {
    closeGuest(guest);

    guest.sessions.clear();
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

      match(request.op)
        .with('exec', () => {
          if (request.session === undefined) {
            startExec(guest, imp, socket, request);
          } else {
            openSession(guest, socket, request);
          }
        })
        .with('session.attach', 'session.kill', 'session.tap', () => {
          openSession(guest, socket, request);
        })
        .with('dial', () => {
          const dial = startGuestDial({ socket, request, imp, handler: options.dial });

          guest.readers.set(socket, dial.readFrame);
        })
        .with('ping', () => {
          socket.end(
            encodeMessageFrame(FRAME_TYPES.response, PingSchema, {
              ok: true,
              version: options.readAgentVersion(),
              uptimeMs: Date.now() - guest.vm.startedAtMs,
              inner: { up: true, restarts: 0 },
              bootId: guest.vm.readBootId(),
              bootSteps: [],
            }),
          );
        })
        .with('activity', () => {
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
          sendRefusal(
            socket,
            'BAD_REQUEST',
            'the test guest has no agent to run a command in; run it without the agent option',
          );
        })
        .with('files.write', 'files.remove', () => {
          sendRefusal(socket, 'BAD_REQUEST', 'the test guest holds no files; use a real imp host');
        })
        .otherwise(() => {
          guest.relay.readFrame(socket, first, frames);
        });
    };

  const stop = (): void => {
    state.stopped = true;

    for (const guest of guests.values()) {
      endGuest(guest);
    }
  };

  return {
    startOnVm: async (vm) => {
      const imp = await options.readImpName(vm.impId);

      if (imp === null || state.stopped) {
        return;
      }

      const guest = guests.get(vm.impId) ?? createGuest(imp);

      guests.set(vm.impId, guest);

      if (vm.purpose === 'wake') {
        closeGuest(guest);
      } else {
        endGuest(guest);

        guest.vm.startedAtMs = Date.now();
      }

      guest.vm.readBootId = vm.readBootId;

      guest.server = await startStubAgent(vm.vsockSocket, createAgent(guest, imp), { stack });
    },
    endOnVm: (impId, isPaused) => {
      const guest = guests.get(impId);

      if (guest === undefined) {
        return;
      }

      if (isPaused) {
        closeGuest(guest);
      } else {
        endGuest(guest);
      }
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

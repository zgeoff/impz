import { rmSync } from 'node:fs';
import type { Socket } from 'node:net';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  RequestSchema,
  decodeMessageFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { AgentErrorCode, Request } from '@impz/agent-protocol';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import type { StubAgentHandler } from '@impz/testing/stand-in/vm/start-stub-agent';
import { match } from 'ts-pattern';
import type { TestExecHandler, TestGuest } from '../types';
import { createRelayGuest } from './create-relay-guest';
import type { RelayGuest } from './create-relay-guest';
import { startGuestExec } from './start-guest-exec';
import type { GuestExec } from './start-guest-exec';

interface GuestVm {
  readonly impId: string;
  readonly vsockSocket: string;
}

export interface TestGuestsOptions {
  // the name of the imp that takes a guest; null for a VM that takes none, such as a builder
  readonly readImpName: (impId: string) => Promise<string | null>;
  readonly exec?: TestExecHandler | undefined;
}

export interface TestGuests {
  // starts the imp's guest on the socket of its new VM
  readonly startOnVm: (vm: GuestVm) => Promise<void>;

  // ends every connection to the imp's guest, as its VM's end does
  readonly endOnVm: (impId: string) => void;
  readonly readGuest: (impId: string) => TestGuest;
  readonly stop: () => void;

  // what the exec handler threw, each error once
  readonly takeErrors: () => unknown[];
}

interface Guest {
  readonly relay: RelayGuest;
  readonly sockets: Set<Socket>;
  readonly execs: Map<Socket, GuestExec>;
  server: { readonly close: () => void } | null;
}

const NO_SESSIONS = 'the test guest has no sessions; run the command without one';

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

  const readEntry = (impId: string): Guest => {
    const guest = guests.get(impId) ?? {
      relay: createRelayGuest(),
      sockets: new Set<Socket>(),
      execs: new Map<Socket, GuestExec>(),
      server: null,
    };

    guests.set(impId, guest);

    return guest;
  };

  const endGuest = (guest: Guest): void => {
    guest.server?.close();
    guest.server = null;

    for (const exec of guest.execs.values()) {
      exec.end();
    }

    for (const socket of guest.sockets) {
      socket.destroy();
    }
  };

  const startExec = (guest: Guest, imp: string, socket: Socket, request: Request): void => {
    if (request.session !== undefined) {
      sendRefusal(socket, 'BAD_REQUEST', NO_SESSIONS);

      return;
    }

    if (options.exec === undefined) {
      sendRefusal(
        socket,
        'EXEC_FAILED',
        'the test impd runs no command; pass guest.exec to startTestImpd',
      );

      return;
    }

    state.nextPid += 1;

    const exec = startGuestExec({
      socket,
      request,
      imp,
      pid: state.nextPid,
      handler: options.exec,
      reportError,
    });

    guest.execs.set(socket, exec);
  };

  const createAgent =
    (guest: Guest, imp: string): StubAgentHandler =>
    (socket, first, frames) => {
      const exec = guest.execs.get(socket);

      if (frames.length > 1) {
        if (exec === undefined) {
          guest.relay.readFrame(socket, first, frames);
        } else {
          exec.readFrame(frames.at(-1) ?? first);
        }

        return;
      }

      guest.sockets.add(socket);
      socket.on('error', () => {});

      socket.once('close', () => {
        guest.sockets.delete(socket);
        guest.execs.delete(socket);
      });

      const request = decodeMessageFrame(RequestSchema, first);

      match(request.op)
        .with('exec', () => {
          startExec(guest, imp, socket, request);
        })
        .with('exec.outer', () => {
          sendRefusal(
            socket,
            'BAD_REQUEST',
            'the test guest has no agent to run a command in; run it without the agent option',
          );
        })
        .with('session.attach', 'session.kill', 'session.tap', () => {
          sendRefusal(socket, 'BAD_REQUEST', NO_SESSIONS);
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

      const guest = readEntry(vm.impId);

      endGuest(guest);

      // the socket file of a VM that ended may still be there
      rmSync(vm.vsockSocket, { force: true });

      guest.server = await startStubAgent(vm.vsockSocket, createAgent(guest, imp), { stack });
    },
    endOnVm: (impId) => {
      const guest = guests.get(impId);

      if (guest !== undefined) {
        endGuest(guest);
      }
    },
    readGuest: (impId) => readEntry(impId).relay.guest,
    stop,
    takeErrors: () => {
      state.areErrorsTaken = true;

      return errors.splice(0);
    },
  };
}

function sendRefusal(socket: Socket, code: AgentErrorCode, message: string): void {
  socket.end(
    encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, { error: { code, message } }),
  );
}

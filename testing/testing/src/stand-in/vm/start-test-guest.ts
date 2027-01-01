import { onTestFinished } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { ErrorResponseSchema, FRAME_TYPES, encodeMessageFrame } from '@impz/agent-protocol';
import type { AgentErrorCode, AgentFrame, InnerStatusSchema, Request } from '@impz/agent-protocol';
import { systemClock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createTestGuests } from '../../guest/create-test-guests';
import type { TestDialHandler, TestExec, TestExecHandler, TestExit } from '../../types';
import { STUB_AGENT_VERSION } from './build-stub-vmm';

export interface TestGuestStartOptions {
  // runs each program; with none, a program runs until its connection ends or the test ends it
  readonly exec?: TestExecHandler;
  readonly dial?: TestDialHandler;
  readonly agentVersion?: string;
  readonly bootId?: string;
  readonly inner?: MessageInitShape<typeof InnerStatusSchema>;

  // the guest waits in a boot template for its claim
  readonly isParked?: boolean;

  // the ops an older agent doesn't know, which it answers with UNKNOWN_OP
  readonly lacks?: readonly string[];

  // an agent from before the output offsets, which has no offset fields, no session.tap and no
  // session.attach-checked, and keeps no log
  readonly lacksOffsets?: boolean;

  // an agent from before the kill grace ignores it
  readonly lacksKillGrace?: boolean;

  // ends the guest; with none, it ends with the test
  readonly stack?: Readonly<AsyncDisposableStack>;
}

interface OpFailure {
  readonly code: AgentErrorCode;
  readonly message: string;
}

interface Program {
  readonly run: TestExec;
  readonly exit: (exit: TestExit) => void;
}

const GUEST_ID = 'guest';

// The test guest on a VM's vsock socket, for a test that starts no impd, or that decides when the
// imp of its impd gets a guest. It takes the place of a guest that listens there already.
export async function startTestGuest(
  vsockSocket: string,
  options: Readonly<TestGuestStartOptions> = {},
) {
  const stack = options.stack ?? createTestStack();
  const received: AgentFrame[] = [];
  const requests: Request[] = [];
  const claims: string[] = [];

  // the agent keeps its answer to the last claim alone, until its VM boots again
  const boot = { id: options.bootId ?? randomUUID(), lastClaim: '' };

  const failures = new Map<string, OpFailure>();
  const programs = new Map<string, Program>();

  const playProgram: TestExecHandler = (run) =>
    new Promise<TestExit>((resolve) => {
      if (run.session !== null) {
        programs.set(run.session, { run, exit: resolve });
      }

      run.closed.addEventListener('abort', () => {
        resolve({ code: 0 });
      });
    });

  const answerFirst = (socket: Socket, request: Request): boolean => {
    const failure = failures.get(request.op);

    if (failure !== undefined) {
      sendError(socket, failure);

      return true;
    }

    if (options.lacks?.includes(request.op) === true) {
      sendError(socket, { code: 'UNKNOWN_OP', message: `unknown op ${request.op}` });

      return true;
    }

    return false;
  };

  const guests = createTestGuests(stack, {
    clock: systemClock,
    readImpName: () => Promise.resolve(GUEST_ID),
    readAgentVersion: () => options.agentVersion ?? STUB_AGENT_VERSION,
    onRequest: (request, frame) => {
      requests.push(request);
      received.push(frame);
    },
    answerFirst,
    exec: options.exec ?? playProgram,
    ...(options.dial !== undefined && { dial: options.dial }),
    ...(options.isParked !== undefined && { isParked: options.isParked }),
    lacksOffsets: options.lacksOffsets,
    lacksKillGrace: options.lacksKillGrace,
    readInner: () => options.inner,
  });

  stack.defer(guests.throwErrors);
  stack.defer(guests.stop);

  const startBoot = (): Promise<void> =>
    guests.startOnVm({
      impId: GUEST_ID,
      vsockSocket,
      purpose: 'boot',
      readBootId: () => boot.id,
      bindGuestControl: () => {},
      reidentifyGuest: (request, endOldBoot) => {
        if (boot.lastClaim !== request.claimId) {
          programs.clear();

          endOldBoot();

          boot.id = randomUUID();
          boot.lastClaim = request.claimId;

          claims.push(request.claimId);
        }

        return boot.id;
      },
      growDrive: () => {},
      shutdown: () => {},
    });

  await startBoot();

  const requireProgram = (session: string): Program => {
    const program = programs.get(session);

    invariant(program !== undefined, `no program of session ${session}`);

    return program;
  };

  return {
    // the first frame of each connection, and the request it holds
    received,
    requests,
    readBootId: () => boot.id,

    // the claim IDs whose identity the guest took, in order; a repeat adds none
    readClaims: () => [...claims],
    readExecs: () => requests.filter((request) => request.op === 'exec'),

    readSession: (name: string) => {
      const session = guests.listSessions(GUEST_ID).find((listed) => listed.name === name);

      return session === undefined
        ? undefined
        : {
            generation: session.executionGeneration ?? '',
            state: session.state,
            isAttached: session.attached,
          };
    },

    // what the program of a session does, when the guest has no exec handler
    writeOutput: (session: string, output: string | Uint8Array): void => {
      requireProgram(session).run.stdout.write(output);
    },
    exitProgram: (session: string, exit: TestExit): void => {
      requireProgram(session).exit(exit);
    },

    failOp: (op: string, failure: OpFailure): void => {
      failures.set(op, failure);
    },
    reboot: async (): Promise<void> => {
      boot.id = randomUUID();
      boot.lastClaim = '';

      programs.clear();

      await startBoot();
    },

    // a process in the imp that connects to a reverse forward
    connect: (target: number | string) => guests.readGuest(GUEST_ID).connect(target),
    close: (): void => {
      guests.endOnVm(GUEST_ID, true);
    },
  };
}

function createTestStack(): AsyncDisposableStack {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return stack;
}

function sendError(socket: Socket, error: OpFailure): void {
  socket.end(encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, { error }));
}

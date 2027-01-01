import { onTestFinished } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { decodeJsonPayload } from '@impz/agent-protocol';
import type { AgentFrame, InnerStatusSchema, Request } from '@impz/agent-protocol';
import { isRecord, systemClock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createTestGuests } from '../../guest/create-test-guests';
import { readGuestReply } from '../../test-utils/read-guest-reply';
import type { TestDialHandler, TestExec, TestExecHandler, TestExit } from '../../types';
import { STUB_AGENT_VERSION } from './build-stub-vmm';
import { createGuestFaults } from './create-guest-faults';
import type { GuestFaultOptions } from './create-guest-faults';

export interface TestGuestStartOptions extends GuestFaultOptions {
  // runs each program; with none, a program runs until its connection ends or the test ends it
  readonly exec?: TestExecHandler;
  readonly dial?: TestDialHandler;
  readonly agentVersion?: string;
  readonly bootId?: string;
  readonly inner?: MessageInitShape<typeof InnerStatusSchema>;

  // the guest waits in a boot template for its claim
  readonly isParked?: boolean;

  // the user that the image names, 'dev' with none
  readonly imageUser?: string;

  // an agent from before the output offsets, which has no offset fields, no session.tap and no
  // session.attach-checked, and keeps no log
  readonly lacksOffsets?: boolean;

  // an agent from before the kill grace ignores it
  readonly lacksKillGrace?: boolean;

  // ends the guest; with none, it ends with the test
  readonly stack?: Readonly<AsyncDisposableStack>;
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

  const faults = createGuestFaults(options);

  const guests = createTestGuests(stack, {
    clock: systemClock,
    readImpName: () => Promise.resolve(GUEST_ID),
    readAgentVersion: () => options.agentVersion ?? STUB_AGENT_VERSION,
    onRequest: (request, frame) => {
      requests.push(request);
      received.push(frame);
    },
    answerFirst: faults.answerFirst,
    sendServiceAnswer: faults.sendServiceAnswer,
    imageUser: options.imageUser,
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

    failOp: faults.failOp,
    cutNextServiceChange: faults.cutNextServiceChange,
    holdNextAnswer: faults.holdNextAnswer,

    // the open connections to the guest, and what ends each of them while the guest runs on
    countConnections: () => guests.countConnections(GUEST_ID),
    cutConnections: (): void => {
      guests.cutConnections(GUEST_ID);
    },
    reboot: async (): Promise<void> => {
      boot.id = randomUUID();
      boot.lastClaim = '';

      programs.clear();

      await startBoot();
    },

    // the guest loses a service that impd knows nothing of losing
    removeService: async (service: string): Promise<void> => {
      const frame = await readGuestReply(vsockSocket, { op: 'services.remove', service });

      const answer = decodeJsonPayload(frame);

      invariant(
        isRecord(answer) && answer['error'] === undefined,
        `the guest kept its service ${service}`,
      );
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

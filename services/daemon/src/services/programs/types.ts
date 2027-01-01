import type { SessionInfo } from '@impz/agent-protocol';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { OpenGuest, UseRequest } from '../../core/uses/types';
import type { Ask, Check } from '../../core/write-imp/ask';
import type { Imp } from '../../core/write-imp/imp';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type {
  AgentAttachRequest,
  AgentExecRequest,
  ConnectedExecStream,
  ExecEvent,
  ExecStream,
} from '../../vm/agent-client/exec-stream';
import type { AgentStreamStart, CheckedAttach, StreamGuest } from '../../vm/agent-client/types';

export type ProgramEvent = ExecEvent;

// how the service reaches the guests of imps on one caller's word
export interface ProgramGuests {
  readonly openGuest: (ask: Ask, how: UseRequest) => Promise<OpenGuest | Refused>;

  // Runs the work while nobody else changes the imp. The work gets the VM that the imp runs then,
  // and null when it runs none.
  readonly withImp: <Result>(
    ask: Ask,
    work: (vmID: string | null) => Promise<Result>,
  ) => Promise<Result | Refused>;
}

// the guest that a program runs in, and its imp as it was when the guest was open
export interface ProgramGuest extends Pick<OpenGuest, 'vmID' | 'dial'> {
  readonly imp: Imp;
}

// what a program gets from the set-up, and the VM that was set up
export interface GuestSetUp {
  readonly vmId: string;
  readonly env: readonly string[];
}

export interface ProgramRequest {
  readonly guests: ProgramGuests;
  readonly ask: Ask & { readonly signal: AbortSignal };
  readonly kind: 'program' | 'session' | 'attach';
  readonly session: string | undefined;
  readonly wakes: boolean;
  readonly setUp: 'skip' | 'optional' | 'required';
  readonly env: readonly string[];
  readonly checkGuest?: (guest: ProgramGuest) => Refused | null;
  readonly open: (
    guest: ProgramGuest,
    env: readonly string[],
    signal: AbortSignal,
  ) => Promise<ConnectedExecStream | Refused>;

  // runs before the start, and answers with what runs after it
  readonly beforeStart?: (
    guest: ProgramGuest,
    signal: AbortSignal,
  ) => Promise<
    ((stream: ConnectedExecStream, signal: AbortSignal) => Promise<Refused | null>) | Refused
  >;
}

export type ProgramStart =
  | { readonly kind: 'attach'; readonly request: AgentAttachRequest }
  | {
      // copy: a tool of the system drive, run as root. agent: beside the guest agent, outside the
      // container that holds the image.
      readonly kind: 'program' | 'session' | 'copy' | 'agent';
      readonly request: AgentExecRequest;
    }
  | {
      // the file server of the system drive, run as the image's own user
      readonly kind: 'sftp';
      readonly request: Omit<AgentExecRequest, 'argv' | 'session'>;
    };

interface ProgramOpening {
  readonly start: ProgramStart;

  // false: refused when the imp doesn't run
  readonly wakes: boolean;

  // refused when the guest can't be set up first
  readonly needsSetUp: boolean;

  // ends the wait, and closes the stream once it is open
  readonly signal: AbortSignal;
}

export interface ProgramStream extends ExecStream {
  readonly impID: ImpID;
  readonly name: string;
}

export type OpenProgram = (
  id: ImpID,
  by: Check,
  opening: ProgramOpening,
) => Promise<ProgramStream | Refused>;

export type AgentStart = Exclude<ProgramStart, { readonly kind: 'sftp' }> & {
  readonly feature?: AgentFeature | undefined;
};

// what a test runs in place of the programs of a guest
export interface ExecBackend {
  readonly openExec: (id: ImpID, request: AgentExecRequest) => Promise<ExecStream>;
  readonly openAttach: (id: ImpID, request: AgentAttachRequest) => Promise<ExecStream>;
}

interface PreparedSession {
  readonly generation: string;

  // the generations that the guest still lists, whose records stay
  readonly listed: readonly string[];
  readonly signal: AbortSignal | undefined;
}

export interface PreparedSessions {
  readonly probe: (impID: string, generation: string) => Promise<boolean>;

  // records the session, and drops the records that the guest no longer lists
  readonly write: (impID: string, session: PreparedSession) => Promise<Refused | null>;
}

export interface SessionCheckDeps {
  readonly preparedSessions: PreparedSessions;
  readonly buildSetUpRefusal: (message: string) => Refused;
}

interface SessionsRead {
  readonly op: 'exec' | 'session.attach';
  readonly signal: AbortSignal;
}

export interface ProgramDrivers {
  readonly openStream: (
    guest: StreamGuest,
    start: AgentStreamStart,
    signal: AbortSignal,
  ) => Promise<ConnectedExecStream | Refused>;

  // null when the guest runs another run of the session by then
  readonly openCheckedAttach: (
    guest: StreamGuest,
    attach: CheckedAttach,
    signal: AbortSignal,
  ) => Promise<ConnectedExecStream | Refused | null>;
  readonly readSessions: (
    guest: StreamGuest,
    read: SessionsRead,
  ) => Promise<readonly SessionInfo[] | Refused>;

  // the refusal of an agent that is too old for what a program needs
  readonly checkFeature: (id: ImpID, feature: AgentFeature) => Refused | null;
}

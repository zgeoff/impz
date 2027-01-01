import type { SessionInfo } from '@impz/agent-protocol';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { Check, CheckedTarget } from '../../core/write-imp/ask';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type {
  AgentAttachRequest,
  AgentExecRequest,
  ConnectedExecStream,
  ExecEvent,
  ExecStream,
} from '../../vm/agent-client/exec-stream';
import type { AgentStreamStart, CheckedAttach, StreamGuest } from '../../vm/agent-client/types';
import type { OpenedExec } from '../../vm/guest-channels/types';

export type ProgramEvent = ExecEvent;

interface ProgramUse<Imp> {
  readonly imp: Imp;
  readonly end: () => void;
}

export interface ProgramRequest<Imp, Stream> {
  readonly target: {
    readonly openGuest: (
      previous: Imp | undefined,
      mode: 'wake' | 'wait',
    ) => Promise<ProgramUse<Imp>>;
    readonly withGuest: <Result>(
      guest: Imp,
      run: (held: Imp) => Promise<Result>,
    ) => Promise<Result>;
  };
  readonly kind: 'program' | 'session' | 'attach';
  readonly session: string | undefined;
  readonly wakes: boolean;
  readonly setUp: 'skip' | 'optional' | 'required';
  readonly signal: AbortSignal | undefined;
  readonly env: readonly string[];
  readonly checkGuest?: (guest: Imp) => void;
  readonly open: (
    guest: Imp,
    env: readonly string[],
    signal: AbortSignal | undefined,
  ) => Promise<Stream>;
  readonly beforeStart?: (
    guest: Imp,
    signal: AbortSignal | undefined,
  ) => Promise<(stream: Stream, signal: AbortSignal | undefined) => Promise<void>>;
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

interface GuestProgram {
  readonly target: CheckedTarget;
  readonly start: AgentStart;
  readonly wakes: boolean;
  readonly needsSetUp: boolean;
}

export type OpenGuestProgram = (request: GuestProgram) => Promise<OpenedExec>;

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

interface SessionsRead {
  readonly op: 'exec' | 'session.attach';
  readonly signal: AbortSignal | undefined;
}

export interface ProgramDrivers {
  readonly openStream: (
    guest: StreamGuest,
    start: AgentStreamStart,
    signal: AbortSignal | undefined,
  ) => Promise<ConnectedExecStream>;

  // null when the guest runs another run of the session by then
  readonly openCheckedAttach: (
    guest: StreamGuest,
    attach: CheckedAttach,
    signal: AbortSignal | undefined,
  ) => Promise<ConnectedExecStream | null>;
  readonly readSessions: (
    guest: StreamGuest,
    read: SessionsRead,
  ) => Promise<readonly SessionInfo[]>;
}

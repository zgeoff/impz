import type { SessionInfo } from '@impz/agent-protocol';
import type { ExecRequirement, ResumeFrom, SessionOutput } from '@impz/api';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { OpenGuest, UseRequest } from '../../core/uses/types';
import type { Ask, Check } from '../../core/write-imp/ask';
import type { Imp } from '../../core/write-imp/imp';

interface ExecRequest {
  readonly argv: readonly string[];
  readonly env?: readonly string[];
  readonly cwd?: string;
  readonly tty: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly user?: string;
  readonly session?: string;
  readonly killGraceMs?: number;
  readonly resumeFrom?: ResumeFrom;
  readonly log?: boolean;

  // beside the guest agent, outside the container that holds the image
  readonly outer?: boolean;
  readonly dropSysAdmin?: boolean;
  readonly require?: readonly ExecRequirement[];
}

export interface AttachRequest {
  readonly session: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly resumeFrom?: ResumeFrom;
  readonly wake?: boolean;
  readonly require?: readonly ExecRequirement[];
}

export type ProgramEvent =
  | { readonly type: 'stdout' | 'stderr'; readonly data: Uint8Array }
  | { readonly type: 'exit'; readonly code: number; readonly signal: number }
  | { readonly type: 'detached'; readonly reason: string };

// a program of a guest, as the guest's agent streams it
export interface GuestStream {
  readonly pid: number;
  readonly session: string | null;
  readonly created: boolean;
  readonly groupKill: boolean;
  readonly output: SessionOutput | null;
  readonly writeStdin: (data: Uint8Array) => void;
  readonly stdinDrained: () => Promise<void>;
  readonly closeStdin: () => void;
  readonly resize: (cols: number, rows: number) => void;
  readonly sendSignal: (signal: number) => void;
  readonly events: () => AsyncGenerator<ProgramEvent, void, undefined>;
  readonly close: () => void;
}

export interface ConnectedGuestStream extends GuestStream {
  readonly ended: Promise<void>;
}

// what a program may need that an older agent lacks
type ProgramFeature = 'sessions' | 'outer-exec' | 'cp' | 'ssh' | 'drop-sys-admin';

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
  ) => Promise<ConnectedGuestStream | Refused>;

  // runs before the start, and answers with what runs after it
  readonly beforeStart?: (
    guest: ProgramGuest,
    signal: AbortSignal,
  ) => Promise<
    ((stream: ConnectedGuestStream, signal: AbortSignal) => Promise<Refused | null>) | Refused
  >;
}

export type ProgramStart =
  | { readonly kind: 'attach'; readonly request: AttachRequest }
  | {
      // copy: a tool of the system drive, run as root. agent: beside the guest agent, outside the
      // container that holds the image.
      readonly kind: 'program' | 'session' | 'copy' | 'agent';
      readonly request: ExecRequest;
    }
  | {
      // the file server of the system drive, run as the image's own user
      readonly kind: 'sftp';
      readonly request: Omit<ExecRequest, 'argv' | 'session'>;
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

export interface ProgramStream extends GuestStream {
  readonly impID: ImpID;
  readonly name: string;
}

export type OpenProgram = (
  id: ImpID,
  by: Check,
  opening: ProgramOpening,
) => Promise<ProgramStream | Refused>;

export type AgentStart = Exclude<ProgramStart, { readonly kind: 'sftp' }> & {
  readonly feature?: ProgramFeature | undefined;
};

// what a test runs in place of the programs of a guest
export interface ExecBackend {
  readonly openExec: (id: ImpID, request: ExecRequest) => Promise<GuestStream>;
  readonly openAttach: (id: ImpID, request: AttachRequest) => Promise<GuestStream>;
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

export interface DialedGuest extends Pick<OpenGuest, 'dial'> {
  readonly id: string;
  readonly name: string;
}

type StreamStart =
  | { readonly kind: 'exec'; readonly request: ExecRequest }
  | { readonly kind: 'attach'; readonly request: AttachRequest };

interface CheckedAttach {
  readonly request: AttachRequest;

  // the run to attach to; null when the guest listed none under the name
  readonly generation: string | null;
}

export interface ProgramDrivers {
  // where the guest agent's own tools are in a guest
  readonly systemAgentPath: string;
  readonly openStream: (
    guest: DialedGuest,
    start: StreamStart,
    signal: AbortSignal,
  ) => Promise<ConnectedGuestStream | Refused>;

  // null when the guest runs another run of the session by then
  readonly openCheckedAttach: (
    guest: DialedGuest,
    attach: CheckedAttach,
    signal: AbortSignal,
  ) => Promise<ConnectedGuestStream | Refused | null>;
  readonly readSessions: (
    guest: DialedGuest,
    read: SessionsRead,
  ) => Promise<readonly SessionInfo[] | Refused>;

  // the refusal of an agent that is too old for what a program needs
  readonly checkFeature: (id: ImpID, feature: ProgramFeature) => Refused | null;
}

import type { Duplex } from 'node:stream';
import type { SessionInfo } from '@impz/agent-protocol';
import type { ResumeFrom, SessionOutput } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type { Call } from '../../api/types';
import type { StopWrite } from '../../core/life/stop/types';
import type { Refused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { ImpID, Log, Trx } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { Rows } from './generated-tables';

// a session as the guest reported it, and when it did
export type SeenSession = SessionInfo & { readonly observedUnixMs?: number };

export interface GuestDial {
  readonly connect: (port: number, signal?: AbortSignal) => Promise<Duplex>;
}

export type TapEvent =
  | { readonly type: 'stdout' | 'stderr'; readonly data: Uint8Array }
  | { readonly type: 'exit'; readonly code: number; readonly signal: number }
  | { readonly type: 'detached'; readonly reason: string };

// a copy of a session's output that takes the terminal from nobody
export interface SessionTap {
  readonly output: SessionOutput | null;
  readonly events: () => AsyncGenerator<TapEvent, void, undefined>;
  readonly close: () => void;
}

export interface SessionLogLimits {
  readonly generationMaxBytes: number;
  readonly impMaxBytes: number;
  readonly impMaxLive: number;
  readonly maxAgeMs: number;
}

export interface LogSegment {
  readonly start: number;
  readonly length: number;
}

export interface GenerationIdentity {
  readonly session: string;
  readonly executionGeneration: string;
  readonly bootId: string;
}

type StopReason = 'disk_full' | 'imp_limit';

export interface GenerationMeta extends GenerationIdentity {
  readonly version: 1;
  readonly startedAt: number;
  readonly origin: number;
  readonly segments: readonly LogSegment[];
  readonly state: 'live' | 'ended';
  readonly endedAt?: number | undefined;
  readonly end?: number | undefined;
  readonly exitCode?: number | null | undefined;
  readonly stopped?: StopReason | undefined;
}

export interface GenerationEnd {
  readonly end?: number;
  readonly exitCode?: number | null;
}

export interface GenerationLog {
  readonly readMeta: () => GenerationMeta;
  readonly setOrigin: (offset: number) => void;

  // a refusal when the host has no room for the bytes
  readonly append: (data: Uint8Array) => Promise<Refused | null>;
  readonly prepareAppend: () => Promise<number>;
  readonly skipTo: (offset: number) => void;
  readonly removeOldestSegment: () => Promise<boolean>;
  readonly finish: (end: Readonly<GenerationEnd>) => Promise<void>;
  readonly stop: (reason: StopReason) => Promise<void>;
  readonly commit: () => Promise<void>;
  readonly abandon: () => void;
}

type WithRoom = <T>(bytes: number, write: () => Promise<T>) => Promise<T | Refused>;

export interface GenerationLogOptions {
  readonly directory: string;
  readonly segmentBytes: number;
  readonly maxBytes: number;
  readonly withRoom: WithRoom;
  readonly now: () => number;
  readonly startTimer: Clock['schedule'];
}

export type LiveMetaReader = (generation: string) => GenerationMeta | null;

export interface LogRange {
  readonly session: string;
  readonly executionGeneration: string;
  readonly from: number;
  readonly limit?: number | undefined;
}

export interface LogRead {
  readonly offset: number;
  readonly gap?: { readonly from: number; readonly to: number };
  readonly data: Uint8Array<ArrayBuffer>;
  readonly meta: GenerationMeta;
}

// append-only files on the host, outside every disk
export interface LogStore {
  readonly locateFolder: (folder: string) => string;
  readonly prepareFolder: (id: ImpID, folder: string) => void;

  // takes over the folder that an older impd gave the imp, and answers the name it keeps
  readonly adoptFolder: (id: ImpID, proposed: string) => string;
  readonly listFolders: () => readonly string[];
  readonly removeOrphans: (candidates: readonly string[], live: ReadonlySet<string>) => void;

  // the names come from the guest, so each is checked before it is used in a file name
  readonly isLogIdentity: (identity: GenerationIdentity) => boolean;
  readonly locateLog: (directory: string, generation: string) => string;
  readonly createLog: (
    options: GenerationLogOptions,
    identity: GenerationIdentity,
  ) => Promise<GenerationLog>;

  // cuts the log back to its count
  readonly loadLog: (options: GenerationLogOptions, meta: GenerationMeta) => Promise<GenerationLog>;

  // null for a log that isn't there; the stored read throws for one that can't be read
  readonly probeLog: (directory: string, generation: string) => boolean;
  readonly readMeta: (log: string) => GenerationMeta | null;
  readonly readStoredMeta: (log: string) => GenerationMeta | null;
  readonly readImpMetas: (
    directory: string,
    readLive: LiveMetaReader,
    readStored?: (log: string) => GenerationMeta | null,
  ) => GenerationMeta[];
  readonly countStoredBytes: (log: string) => number;
  readonly readRange: (
    directory: string,
    readLive: LiveMetaReader,
    range: LogRange,
  ) => Promise<LogRead | Refused>;
  readonly removeLog: (directory: string, generation: string) => void;
  readonly removeExpiredLogs: (directory: string, readLive: LiveMetaReader, cutoff: number) => void;
  readonly removeEmptyFolders: (directory: string) => void;

  // the mark of a removed log, so the same generation never gets a log again
  readonly writeTombstone: (directory: string, generation: string) => void;
  readonly probeTombstone: (directory: string, generation: string) => boolean;
  readonly pruneTombstones: (directory: string, keep?: ReadonlySet<string>) => void;
}

export interface LogDeps {
  readonly limits: SessionLogLimits;
  readonly store: LogStore;
  readonly log: Pick<Log, 'info' | 'warn'>;
  readonly now: () => number;
  readonly startTimer: Clock['schedule'];
  readonly withRoom: WithRoom;
  readonly inOrder: <T>(key: string, task: () => Promise<T>) => Promise<T>;

  // NOT_FOUND: no session of that name, with what the guest knows of its last run as its data
  readonly openTap: (
    dial: GuestDial,
    session: string,
    from?: ResumeFrom,
  ) => Promise<SessionTap | Refused>;
}

interface SavedMemory {
  readonly id: string;
  readonly meta: unknown;
}

export interface SessionStoreDeps {
  readonly openTables: OpenTables<Rows['perImp']>;
  readonly transact: <T>(
    work: (trx: Trx) => Promise<T | Refused>,
    joined?: Parameters<StopWrite>[0],
  ) => Promise<T | Refused>;
  readonly writeImp: ImpWriter['writeImp'];
  readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
  readonly readSleep: (id: ImpID, trx: Trx) => Promise<SavedMemory | undefined>;

  // the form that a list of sessions is stored in
  readonly savedForm: {
    readonly format: (sessions: readonly SeenSession[]) => string;
    readonly parse: (text: string) => readonly SeenSession[] | undefined;

    // the list that an older impd kept in the sleep's own record
    readonly readLegacy: (meta: unknown) => readonly SeenSession[] | undefined;
  };
}

export type SessionGuestImp = Pick<Imp, 'id' | 'name' | 'state' | 'vmID'>;

export interface ImpNews {
  readonly before: Imp | null;
  readonly after: Imp | null;
}

// one use of a running guest that keeps no imp awake
interface GuestLook {
  readonly imp: SessionGuestImp;

  // null while the guest can't be asked
  readonly dial: GuestDial | null;

  // the row still says that it runs, and its VM is gone
  readonly isGone: boolean;
  readonly end: () => void;
}

interface OpenedGuest {
  readonly vmID: string | null;
  readonly dial: GuestDial;
  readonly end: () => void;
}

export interface OpenedSession extends Pick<SessionTap, 'output'> {
  readonly session: string | null;
}

export interface SessionsDeps extends SessionStoreDeps, LogDeps {
  readonly followImps: (which: 'all', listener: (change: ImpNews) => void) => () => void;

  // each named session that a program opens
  readonly followOpened: (listener: (imp: SessionGuestImp, opened: OpenedSession) => void) => void;
  readonly dialImp: (imp: Pick<Imp, 'name' | 'vmID'>) => GuestDial;

  // never starts the imp, and refuses when it isn't there
  readonly lookAtGuest: (imp: Call['imp']) => Promise<GuestLook | Refused>;

  // Counts as an exec, and wakes the imp. A refusal names only the other imps that the caller may
  // see, and calls this one what the caller did.
  readonly openGuest: (
    call: Pick<Call, 'imp' | 'by' | 'caller'>,
    reference: string,
  ) => Promise<OpenedGuest | Refused>;

  // null from an agent that lists none
  readonly askSessions: (
    dial: GuestDial,
    signal?: AbortSignal,
  ) => Promise<readonly SessionInfo[] | null>;
  readonly endSession: (dial: GuestDial, name: string) => Promise<Refused | null>;
  readonly getSignalName: (signal: number) => string;
}

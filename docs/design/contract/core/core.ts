import type { HostCheck } from './ask';
import type { OpenClaims } from './claim';
import type { Feature, OperationDefinition } from './feature';
import type { Files, Holder } from './files';
import type { Imp, Owner } from './imp';
import type { Imps } from './imps';
import type { Refused } from './refused';
import type { LibraryDatabase, LibraryTables, OpenTables } from './tables';
import type { ImpID, Json, Stop, Trx } from './types';

export interface OperationError {
  readonly code: string;
  readonly message: string;
}

// set while nobody works on it: this impd doesn't know its steps, or a step can't be settled
export interface Parked {
  readonly why: string;
}

export interface OperationStepState {
  readonly name: string;
  readonly state: 'queued' | 'running' | 'succeeded' | 'failed';
}

export interface StoredOperation {
  readonly id: string;
  readonly kind: string;
  readonly impID: ImpID | null;

  // whoever asked for it; null for impd itself
  readonly startedBy: Owner | null;

  // goes up with each change
  readonly revision: number;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;

  // in the order in which they run
  readonly steps: readonly OperationStepState[];

  // what the last step gave; null until the work has succeeded
  readonly result: Json;

  // parked: it is open and waits, and "parked" says for what
  readonly state: 'queued' | 'running' | 'parked' | 'succeeded' | 'failed' | 'cancelled';
  readonly error: OperationError | null;
  readonly parked: Parked | null;
}

// work that goes on after its caller was answered
export interface Begun<T> {
  // null when the work ended without storing any, such as a stop of a stopped imp
  readonly operationID: string | null;
  readonly ended: Promise<T | Refused>;
}

export interface NewOperation {
  readonly input: Json;

  // a key that was used gives the first operation again
  readonly key: string;
  readonly startedBy: Owner | null;

  // the imp that the work is on, for whoever lists operations; none for work on no imp
  readonly impID?: ImpID;
}

export interface OperationRef {
  readonly operationID: string;
}

export interface OperationFilter {
  readonly id?: string;
  readonly impID?: ImpID;
  readonly isOpen?: boolean;
  readonly limit?: number;
}

export interface Operations {
  // commits with the caller's rows, and runs after them
  readonly start: (
    trx: Trx,
    definition: OperationDefinition,
    work: NewOperation,
  ) => Promise<OperationRef>;

  // Runs the work, and answers once it has stored its first operation or has ended without one. The
  // work goes on when nobody waits. Throws inside a turn or a transaction.
  readonly begin: <T>(
    startedBy: Owner | null,
    work: () => Promise<T | Refused>,
  ) => Promise<Begun<T> | Refused>;
  readonly list: (filter: OperationFilter, trx?: Trx) => Promise<readonly StoredOperation[]>;

  // says only that some operation changed; read it again, and compare its revision
  readonly follow: (listener: () => void) => () => void;

  // TOO_LATE once a final step has started or the work has ended
  readonly cancel: (id: string, by: HostCheck) => Promise<Refused | null>;
}

// what the core itself logs, each for a fact that a client hears of
export type CoreEventKind =
  | 'created'
  | 'removed'
  | 'booted'
  | 'woke'
  | 'slept'
  | 'stopped'
  | 'failed'
  | 'repaired'
  | 'adopted'
  | 'restored'
  | 'resized'
  | 'updated'
  | 'GovernorDecision';

// The body of a change in an imp's life. A reader ignores a key that isn't here.
export interface ImpChangeBody {
  readonly durationMs?: number;

  // the ms of each step, in the order in which they ran
  readonly steps?: Readonly<Record<string, number>>;
  readonly trigger?: string;
  readonly coldBootReason?: string;
}

// the body of a decision about host memory
export interface MemoryDecisionBody {
  readonly decision: 'admitted' | 'refused' | 'slept';
}

// a place in the one log; another log, or one cut past it, has no such place
export type EventPosition = string & { readonly eventPosition: true };

export interface NewEvent {
  readonly kind: string;
  readonly impID: ImpID | null;
  readonly body: Json;
}

export interface StoredEvent {
  readonly position: EventPosition;
  readonly atMs: number;

  // one of the core's own kinds, or the word of the feature that wrote it
  readonly kind: string;

  // the imp as the event left it, for whoever decides who may see the event; null when it is gone
  readonly imp: Imp | null;

  // the imp before it, for the core's own events; null when there was none
  readonly was: Imp | null;
  readonly body: Json;
}

export interface EventPage {
  readonly events: readonly StoredEvent[];
  readonly next: EventPosition;
}

export interface Events {
  readonly append: (trx: Trx, event: NewEvent) => Promise<void>;

  // What came after a position, and where to go on. null gives no events and the end of the log.
  // Refused when the log no longer reaches back that far.
  readonly read: (
    after: EventPosition | null,
    limit: number,
    trx?: Trx,
  ) => Promise<EventPage | Refused>;

  // says only that there is more to read
  readonly follow: (listener: () => void) => () => void;
}

export interface Holds {
  readonly buildHolder: (key: string) => Holder;
}

// what the composition root gives the core from the settings of other parts
export interface CoreNames {
  // host labels that no imp and no service gets, such as the API's own: NAME_RESERVED
  readonly reservedLabels: readonly string[];
}

export interface StopOptions {
  // sleeps every imp that has a VM, a claimed one too: its VM would die with impd
  readonly sleepImps: boolean;
}

export interface Stopped {
  readonly isDone: boolean;
}

// only the composition root holds this one; a part gets the calls that its needs name
export interface Core {
  readonly imps: Imps;
  readonly files: Files;

  // Rolls back when the work returns a refusal, and gives that refusal back. A read inside the work
  // that isn't given its trx throws at once.
  readonly transact: <T>(
    work: (trx: Trx, atMs: number) => Promise<T | Refused>,
  ) => Promise<T | Refused>;

  // each is opened once for each feature name; start-up throws on a second time
  readonly openTables: OpenTables;
  readonly openClaims: OpenClaims;
  readonly openHolds: (feature: string) => Holds;
  readonly openLibraryTables: (spec: LibraryTables) => LibraryDatabase;
  readonly operations: Operations;
  readonly events: Events;

  // one moment of every table, without the secret columns, and with its open operations ended
  readonly copyDatabase: (target: string) => Promise<void>;

  // ends every wait of a feature when impd stops
  readonly stopping: Stop;

  // an empty list is a whole impd: it makes, sleeps, wakes and removes imps
  readonly start: (features: readonly Feature[]) => Promise<void>;
  readonly stop: (options: StopOptions) => Promise<Stopped>;

  // true once "start" has returned
  readonly isStarted: () => boolean;
}

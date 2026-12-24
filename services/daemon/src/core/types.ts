import type {
  Imp as ApiImp,
  ImpAttributes,
  ImpChangeReason,
  ImpEventDetail,
  Scope,
} from '@impz/api';
import type { TRX, WRITABLE } from './constants';

// The one open database transaction. It runs no SQL: rows go through a feature's tables.
export interface Trx {
  readonly [TRX]: true;
}

export type ImpID = string & { readonly impID: true };

// An expected "no", as a value. A transaction whose work returns one rolls back.
export interface Refused {
  readonly kind: 'refused';

  // a code of the API contract
  readonly code: string;

  // The whole text, which every client prints as it is. This one is for a reader who is nobody in
  // particular, and so is the data.
  readonly message: string;
  readonly data?: unknown;

  // the text and the data for one caller, when they depend on who asks
  readonly showTo?: (caller: Caller | null) => Pick<Refused, 'message' | 'data'>;
  readonly cause?: unknown;
}

export interface Imp extends Omit<ImpAttributes, 'id'> {
  readonly id: ImpID;
  readonly state: ApiImp['state'];
}

// Proof that the core let a write about this imp through, in this transaction.
export interface WritableImp extends Imp {
  readonly [WRITABLE]: true;
}

// Decides on the imp as it is now, inside the write.
type Check = (trx: Trx, imp: Imp) => Promise<Refused | null>;

// Which imp, on whose word: a request's check, or impd's own work.
export interface Ask {
  readonly id: ImpID;
  readonly by: Check | 'impd';
}

interface ImpChange {
  readonly lastActiveAtMs?: number;

  // idle sleep and the RAM governor pass over the imp until then; null lets them take it
  readonly awakeUntilMs?: number | null;
}

// One imp, held by this caller alone until the callback ends.
export interface Held {
  readonly imp: Imp;

  // wakes or boots the imp, and returns at once when it runs
  readonly start: () => Promise<Refused | null>;
}

export interface Imps {
  readonly listImps: () => Promise<readonly Imp[]>;

  // Waits for a turn, checks, runs the work. Throws inside another turn or a transaction.
  readonly withImp: <T>(
    ask: Ask,
    work: (held: Held) => Promise<T | Refused>,
  ) => Promise<T | Refused>;

  // Refuses an imp that is gone or moving, and one that the check refuses. An empty change only asks.
  readonly writeImp: (trx: Trx, ask: Ask, change: ImpChange) => Promise<WritableImp | Refused>;
}

export type Transact = <T>(work: (trx: Trx) => Promise<T | Refused>) => Promise<T | Refused>;

export interface ImpEvent {
  readonly impID: ImpID;
  readonly kind: ImpChangeReason;
  readonly body?: ImpEventDetail;
}

// Logs a change of the imp, as it is in this transaction.
type AppendEvent = (trx: Trx, event: ImpEvent) => Promise<void>;

type WriteLog = (imp: Imp, message: string, values: Readonly<Record<string, string>>) => void;

// A feature's tables, by name. Each row is about one imp and goes when the imp goes.
export type TableSet<T> = { readonly [Name in keyof T]: { readonly impID: ImpID } };

type WithoutImp<Row> = Omit<Row, 'impID'>;

export interface Query<Row> {
  readonly where: <Column extends keyof Row & string>(
    column: Column,
    is: '=' | '<=' | '>',
    value: Row[Column],
  ) => Query<Row>;
  readonly list: () => Promise<readonly Row[]>;
}

// A column is the field's name in snake case: impID is imp_id.
export interface Tables<T> {
  // inside a transaction, a read without its trx throws
  readonly select: <Name extends keyof T & string>(table: Name, trx?: Trx) => Query<T[Name]>;

  // replaces the row that has the same primary key
  readonly putFor: <Name extends keyof T & string>(
    trx: Trx,
    imp: WritableImp,
    table: Name,
    row: WithoutImp<T[Name]>,
  ) => Promise<void>;
  readonly removeFor: <Name extends keyof T & string>(
    trx: Trx,
    imp: WritableImp,
    table: Name,
    where: Partial<WithoutImp<T[Name]>>,
  ) => Promise<void>;
}

export interface TablesSpec<T> {
  readonly feature: string;
  readonly perImp: { readonly [Name in keyof T]: true };
}

// Throws when a table is open already, so no feature reads another's.
export type OpenTables = <T extends TableSet<T>>(spec: TablesSpec<T>) => Tables<T>;

export interface StopNotice {
  readonly to: 'sleeping' | 'stopped';

  // asked   a feature may refuse
  // forced  no feature may refuse
  readonly how: 'asked' | 'forced';
}

// Rows about a stop that has already happened, so they can't refuse it.
export type Rows = (trx: Trx, imp: WritableImp) => Promise<void>;

interface Hooks {
  // Runs before a requested sleep, a requested stop and a move's stop. impd's shutdown, a destroy and
  // a rollback of a checkpoint never ask.
  readonly beforeStop?: (imp: Imp, stop: StopNotice) => Promise<Refused | Rows | null>;
}

// The fields of the API's imp that a feature fills, for one caller, or for nobody in particular.
export type ShowImp = (imp: Pick<Imp, 'id' | 'name'>, caller: Caller | null) => Partial<ApiImp>;

export interface Feature {
  readonly name: string;
  readonly hooks?: Hooks;

  // reads once for all the imps, so what it shows is as of one moment
  readonly readView?: (ids: readonly ImpID[]) => Promise<ShowImp>;

  // what a move leaves behind, for the log, such as "2 note(s)"; null when nothing
  readonly readLeftBehind?: (id: ImpID) => Promise<string | null>;

  // SQL statements by migration name. Each runs once, in the order of the names.
  readonly migrations?: Readonly<Record<string, readonly string[]>>;
}

export interface Core {
  readonly imps: Imps;
  readonly transact: Transact;
  readonly openTables: OpenTables;
  readonly appendEvent: AppendEvent;
  readonly writeLog: WriteLog;
  readonly now: () => number;
}

// Who sends a request.
export interface Caller {
  // for messages, such as "token ci"
  readonly name: string;

  // null for a caller whose name another can take later, so it can own nothing
  readonly owner: { readonly storedID: string; readonly display: string } | null;
  readonly isHostManager: boolean;

  // whether a stored owner ID is this caller's
  readonly isOwnerOf: (storedID: string) => boolean;
  readonly canReach: (imp: Imp, scope: Scope) => boolean;
}

// One request, as a feature's route gets it. Each require call throws the API's error.
export interface Call {
  readonly caller: Caller;

  // the imp that an input field names, for a call whose access rule names the field
  readonly requireAsk: (field: string, reference: string) => Ask;

  // the imp of a reference that the access rule doesn't cover
  readonly requireReachableImp: (reference: string, scope: Scope) => Promise<Imp>;
  readonly requireLive: () => Promise<void>;
  readonly requireAllowed: <T>(result: T | Refused) => T;
}

// what a feature's router is built on
export interface RouteContext {
  readonly call: Call;
}

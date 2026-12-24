import type { ImpState } from '@impz/api';
import type { TRX, WRITABLE } from './constants';
import type { Definition } from './definition-schema';
import type { CopyPath, WholePath } from './field-rules';

export type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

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
  readonly message: string;
  readonly data?: unknown;
  readonly cause?: unknown;
}

export interface Imp extends Definition {
  readonly id: ImpID;
  readonly state: ImpState;

  // whose claim is on it, for everyone; only its owner can read the key
  readonly claim: { readonly feature: string; readonly isHidden: boolean } | null;
}

// Proof that the core let a write about this imp through, in this transaction.
export interface WritableImp extends Imp {
  readonly [WRITABLE]: true;
}

export type ClaimToken = string & { readonly claimToken: true };

export interface Claim {
  readonly token: ClaimToken;

  // what everyone else is told
  readonly refusal: Pick<Refused, 'code' | 'message' | 'data'>;

  // keep: the owner may copy the imp, change it and end the claim, and nobody may start it. remove:
  // all that is left is to remove it.
  readonly ownerMay: 'keep' | 'remove';
  readonly isHidden: boolean;
}

type Check = (trx: Trx, imp: Imp) => Promise<Refused | null>;

// Which imp, on whose word: a request's check, or impd's own work.
export interface Ask {
  readonly id: ImpID;
  readonly by: Check | 'impd';
  readonly token?: ClaimToken;
}

interface ImpChange {
  // null ends the claim
  readonly claim?: Claim | null;
}

export type Holder = string & { readonly holder: true };

export interface Hold {
  readonly holder: Holder;

  // a holder uses each label once
  readonly label?: string;
}

export interface SavedFiles {
  readonly id: string;
  readonly kind: string;
  readonly origin: ImpID | null;

  // the imp's disk size, which the file may not reach
  readonly diskBytes: number;

  // the file's own size and sha256, once it is sealed
  readonly sealed: { readonly digest: string; readonly bytes: number } | null;
  readonly createdAtMs: number;
  readonly holds: readonly Hold[];
}

export interface NewFiles extends Pick<
  SavedFiles,
  'id' | 'kind' | 'origin' | 'diskBytes' | 'createdAtMs'
> {
  readonly sealed: NonNullable<SavedFiles['sealed']>;
  readonly holder: Holder;
}

export interface FilesFilter {
  readonly ids?: readonly string[];
  readonly holder?: Holder;
  readonly kind?: string;
}

export interface Files {
  // The files, their row and the hold appear together or not at all. Files with this ID that are here
  // already are held and given back.
  readonly createFiles: (
    files: NewFiles,
    write: (path: string) => Promise<void>,
  ) => Promise<SavedFiles | Refused>;
  readonly listFiles: (filter: FilesFilter, trx?: Trx) => Promise<readonly SavedFiles[]>;
  readonly holdFiles: (trx: Trx, id: string, hold: Hold) => Promise<Refused | null>;

  // all of the holder's, or one
  readonly dropFiles: (trx: Trx, holder: Holder, id?: string) => Promise<void>;
  readonly readPath: (id: string) => Promise<string>;

  // waits until each has its digest, and answers in the order asked
  readonly sealFiles: (
    ids: readonly string[],
    signal: AbortSignal,
  ) => Promise<readonly SavedFiles[]>;
}

export interface CaptureRequest {
  readonly kind: string;
  readonly holder: Holder;
}

interface StopRequest {
  readonly how: 'asked';
}

// One imp, held by this caller alone until the callback ends.
export interface Held {
  readonly imp: Imp;
  readonly claim: (trx: Trx, claim: Claim) => Promise<WritableImp | Refused>;

  // asked: whatever keeps the imp awake may refuse
  readonly stop: (request: StopRequest) => Promise<Imp | Refused>;
  readonly capture: (request: CaptureRequest) => Promise<SavedFiles | Refused>;

  // the VM, the slot, the disk and at last the row
  readonly remove: () => Promise<Refused | null>;
}

// what a copy did not bring along
export interface Left {
  readonly what: string;
  readonly why: string;
}

// drop: reported. refuse: stops the copy. Both only when the value isn't the initial one. silent: the
// core writes and reports nothing.
type PartRule = 'carry' | 'drop' | 'refuse' | 'silent';

// what a feature keeps about an imp that goes with the imp
export interface Part<T extends Json> {
  readonly name: string;
  readonly initial: T;
  readonly parse: (value: Json) => T | Refused;

  // the saved files that a value names, oldest first, which travel with the copy
  readonly files?: (value: T) => readonly string[];
  readonly read: (trx: Trx, id: ImpID) => Promise<T>;

  // in the transaction that inserts the imp; returns what it could not bring
  readonly write: (trx: Trx, imp: WritableImp, value: T) => Promise<readonly Left[] | Refused>;
  readonly rules: Readonly<Record<CopyPath, PartRule>>;
}

// a part as the core sees it
export type StoredPart = Omit<Part<Json>, 'parse' | 'files'> & {
  readonly files: (value: Json) => readonly string[];
};

// An imp's definition and its features' parts, on their way to another imp. Its JSON is a stored
// format.
export interface ImpCopy<P extends CopyPath> {
  readonly path: P;
  readonly definition: Definition;
  readonly parts: readonly { readonly part: string; readonly value: Json }[];
  readonly left: readonly Left[];
  readonly files: readonly string[];
  readonly toJson: () => Json;
}

export interface NewImp {
  // a copy on a path that carries each field, so its creator gives none
  readonly copy: ImpCopy<WholePath>;
  readonly id: ImpID;
  readonly claim?: Claim;

  // the disk, which the new imp gets a copy of
  readonly files: string;
}

export interface RetriedImp {
  readonly retry: { readonly caller: string; readonly key: string; readonly request: Json };

  // runs only for a key whose create hasn't ended
  readonly resolve: () => Promise<NewImp | Refused>;
}

export interface CreatedImp {
  readonly id: ImpID;
  readonly left: readonly Left[];
}

export interface Imps {
  // finds a hidden imp too
  readonly readImp: (id: ImpID, trx?: Trx) => Promise<Imp | null>;

  // Waits for a turn, checks, runs the work. Throws inside another turn or a transaction.
  readonly withImp: <T>(
    ask: Ask,
    work: (held: Held) => Promise<T | Refused>,
  ) => Promise<T | Refused>;

  // Refuses an imp that is gone or claimed, and one that the check refuses. An empty change only asks.
  // With a token that doesn't fit, the code is NOT_FOUND, CLAIM_ENDED or CLAIM_CHANGED.
  readonly writeImp: (trx: Trx, ask: Ask, change: ImpChange) => Promise<WritableImp | Refused>;
  readonly exportImp: <P extends CopyPath>(
    trx: Trx,
    imp: WritableImp,
    path: P,
  ) => Promise<ImpCopy<P> | Refused>;
  readonly parseCopy: <P extends CopyPath>(path: P, json: Json) => ImpCopy<P> | Refused;

  // Answers once the imp is there, stopped. The same key gives the first imp again, after a kill too.
  readonly createImp: (input: RetriedImp) => Promise<CreatedImp | Refused>;
  readonly readNameClash: (
    wanted: Pick<Definition, 'name' | 'project' | 'servicePorts'>,
  ) => Promise<Refused | null>;
}

export type Transact = <T>(
  work: (trx: Trx, atMs: number) => Promise<T | Refused>,
) => Promise<T | Refused>;

export interface Claims {
  readonly buildToken: (key: string) => ClaimToken;
}

export interface ClaimsSpec {
  readonly feature: string;

  // Gets each claim of this feature at every start, once the imp matches its VM
  readonly recover: (imp: Imp, key: string) => Promise<void>;
}

export type OpenClaims = (spec: ClaimsSpec) => Claims;

export type OpenHolds = (feature: string) => { readonly buildHolder: (key: string) => Holder };

export interface Query<Row> {
  readonly where: <Column extends keyof Row & string>(
    column: Column,
    is: '=' | '<=' | '>',
    value: Row[Column],
  ) => Query<Row>;
  readonly list: () => Promise<readonly Row[]>;
}

// A feature's own tables, by name. A column is the field's name in snake case: impID is imp_id.
export interface Tables<T> {
  // inside a transaction, a read without its trx throws
  readonly select: <Name extends keyof T & string>(table: Name, trx?: Trx) => Query<T[Name]>;

  // replaces the row that has the same primary key
  readonly put: <Name extends keyof T & string>(
    trx: Trx,
    table: Name,
    row: T[Name],
  ) => Promise<void>;
}

export interface TablesSpec<T> {
  readonly feature: string;
  readonly own: { readonly [Name in keyof T]: true };
}

// Throws when a table is open already, so no feature reads another's.
export type OpenTables = <T extends { readonly [Name in keyof T]: object }>(
  spec: TablesSpec<T>,
) => Tables<T>;

export interface Feature {
  readonly name: string;
  readonly part?: StoredPart;

  // after every imp matches its VM and every claim had its recovery
  readonly afterImps?: () => Promise<void>;

  // SQL statements by migration name. Each runs once, in the order of the names.
  readonly migrations?: Readonly<Record<string, readonly string[]>>;
}

export interface Core {
  readonly imps: Imps;
  readonly files: Files;
  readonly transact: Transact;
  readonly openTables: OpenTables;
  readonly openClaims: OpenClaims;
  readonly openHolds: OpenHolds;
  readonly start: (features: readonly Feature[]) => Promise<void>;
}

import type { ImpState } from '@impz/api';
import type { Call, PartCaller } from '../../api/types';
import type { Begun } from '../../core/events/types';
import type { Files, Hold } from '../../core/files/types';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, Log, Trx } from '../../core/tables/types';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { CheckpointRecord, ToAPICheckpoint } from './checkpoint-record';
import type { CheckpointPins } from './create-checkpoint-pins';

interface CheckpointFiles {
  readonly id: string;
  readonly storageKey: string;
}

// The holders that are imps: the prefix with an imp's ID after it, and none that starts with `except`
interface ImpHolders {
  readonly prefix: string;
  readonly except: string;
}

// The saved files of the host, as one connection reads and writes them. A holder is its prefix with
// a key after it, which is the imp's ID for the files that an imp holds.
export interface CheckpointStore {
  // Those that an imp holds, newest first. Files that several imps hold come once for each.
  readonly listHeld: (
    holders: ImpHolders,
    wanted: Readonly<{ id: string } | { impID: string }>,
  ) => Promise<CheckpointRecord[]>;

  // those of the IDs that no imp holds, newest first
  readonly listUnheld: (
    holders: ImpHolders,
    ids: readonly string[],
  ) => Promise<
    readonly { readonly checkpoint: CheckpointRecord; readonly digest: string | null }[]
  >;

  // every one that a holder with the prefix keeps
  readonly listFiles: (holderPrefix: string) => Promise<readonly CheckpointFiles[]>;
  readonly listHolders: (holderPrefix: string) => Promise<readonly string[]>;
  readonly readDigests: (ids: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;
  readonly listImpIDs: () => Promise<readonly string[]>;
  readonly appendEvent: (
    atMs: number,
    ev: 'CheckpointAdded' | 'CheckpointRemoved',
    checkpoint: CheckpointRecord,
  ) => Promise<void>;
}

// the same, in the transaction that writes the row of an imp that arrives
export interface CopiedCheckpointStore extends CheckpointStore {
  // Holds the files for the imp, beside any other imp that holds them. Files that name no imp as
  // their origin get this one. It throws on a label that the holder uses.
  readonly giveFiles: (id: string, impID: string, hold: Hold) => Promise<void>;
}

// 0 turns a limit off
export interface CheckpointLimits {
  readonly maxCount: number;
  readonly maxBytes: number;
}

// what the feature reads of the imp whose turn it has
export interface HeldFacts {
  readonly name: string;
  readonly project: string | null;
  readonly state: ImpState;
  readonly vmID: string | null;
  readonly diskBytes: number;
}

interface CaptureRequest {
  readonly id: FilesID;
  readonly hold: Hold;
}

// an imp in its turn, with what may be done to its disk meanwhile
export interface HeldImp {
  readonly imp: HeldFacts;

  // Copies the disk to files under that ID. It wakes a sleeping imp, and leaves it awake. Both
  // refuse when somebody cancelled the work, and when the disk or the host's memory has no room.
  readonly capture: (request: CaptureRequest) => Promise<Refused | null>;
  readonly restore: (checkpoint: CheckpointRecord) => Promise<Refused | null>;
}

export type Caller = Pick<Call, 'impID' | 'imp' | 'by' | 'caller'>;

export interface CheckpointDeps {
  readonly store: CheckpointStore;

  // what the open transaction reads
  readonly openStore: (trx: Trx) => Omit<CheckpointStore, 'appendEvent'>;
  readonly transact: <T>(
    work: (trx: Trx, atMs: number) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
  readonly writeImp: ImpWriter['writeImp'];
  readonly files: Pick<Files, 'dropFiles'>;
  readonly pins: CheckpointPins;

  // runs work that a caller asked for, and answers with the first operation that it stores
  readonly begin: <T>(
    startedBy: PartCaller['principal']['id'],
    work: () => Promise<T | Refused>,
  ) => Promise<Begun<T> | Refused>;

  // Waits for the imp's turn, and then checks the caller again. It refuses a claimed imp.
  readonly withImp: <T>(
    call: Caller,
    work: (held: HeldImp) => Promise<T | Refused>,
  ) => Promise<T | Refused>;

  // in the same transaction
  readonly appendRemoved: (trx: Trx, checkpoint: CheckpointRecord) => Promise<void>;
  readonly readDiskState: (storageKey: string) => Promise<'present' | 'missing' | 'unreadable'>;

  // throws on a disk that it can't read
  readonly probeDisk: (checkpoint: CheckpointRecord) => Promise<boolean>;
  readonly toCheckpoint: ToAPICheckpoint;

  // refuses while the host's disk is short of its reserve
  readonly requireRoom: () => Promise<void>;

  // removes the files that nothing holds, and waits for that
  readonly runRetention: () => Promise<void>;
  readonly limits: CheckpointLimits;
  readonly nowMs: () => number;
  readonly buildLog: (impName: string) => Log;
  readonly logWarning: Log['warn'];
}

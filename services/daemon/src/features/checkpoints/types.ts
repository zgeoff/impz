import type { ImpState } from '@impz/api';
import type { Call, PartCaller } from '../../api/types';
import type { Begun } from '../../core/events/types';
import type { Files, Hold } from '../../core/files/types';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, Log, Trx } from '../../core/tables/types';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import type { CheckpointRecord } from './checkpoint-record';
import type { CheckpointPins } from './create-checkpoint-pins';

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
  // refuse with CANCELLED when somebody cancelled the work.
  readonly capture: (request: CaptureRequest) => Promise<Refused | null>;
  readonly restore: (checkpoint: CheckpointRecord) => Promise<Refused | null>;
}

export type Caller = Pick<Call, 'impID' | 'imp' | 'by' | 'caller'>;

export interface CheckpointDeps {
  readonly db: ImpDatabase;
  readonly readQueries: (trx: Trx) => ImpQueries;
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

  // writes rows that no part owns yet, in the same transaction
  readonly writeLegacy: (
    trx: Trx,
    write: (db: ImpQueries, atMs: number) => Promise<void>,
  ) => Promise<void>;
  readonly readDiskState: (storageKey: string) => Promise<'present' | 'missing' | 'unreadable'>;

  // refuses while the host's disk is short of its reserve
  readonly requireRoom: () => Promise<void>;

  // removes the files that nothing holds, and waits for that
  readonly runRetention: () => Promise<void>;
  readonly limits: CheckpointLimits;
  readonly nowMs: () => number;
  readonly buildLog: (impName: string) => Log;
  readonly logWarning: Log['warn'];
}

import type { Bytes, FilesID, ImpID } from '../../tables/types';

export interface SweepRequest {
  readonly removesUnknown: boolean;
  readonly isDryRun: boolean;
}

export interface Kept {
  readonly name: string;
  readonly why: string;
}

export interface Swept {
  readonly removed: readonly string[];
  readonly kept: readonly Kept[];
}

export interface MeasuredDisk {
  readonly bytes: number;
  readonly isUpperBound: boolean;
}

export interface DiskUse {
  readonly byImp: ReadonlyMap<ImpID, MeasuredDisk>;

  // some disks could not be measured
  readonly isPartial: boolean;
}

// the operation that a stage is named for
export type WorkID = string & { readonly workID: true };

interface Swapped {
  readonly kind: 'swapped';
  readonly diskBytes: number;
  readonly needsFiles: boolean;
}

interface NotSwapped {
  readonly kind: 'unchanged' | 'unsettled';
  readonly why: string;
}

// What proves which disk is which: the file's inode number on XFS, the dataset's guid on ZFS. A rename
// keeps it, and no two stages share one.
export type StageMark = string & { readonly stageMark: true };

// swapped: the disk with the stage's mark is in place, also when an earlier call did it. unchanged: the old disk is
// whole and in place. unsettled: neither is, or nobody can tell, so keep the imp held and ask again.
export type Swap = Swapped | NotSwapped;

export interface LiveNames {
  readonly imps: ReadonlySet<ImpID>;
  readonly files: ReadonlySet<FilesID>;
  readonly openWork: ReadonlySet<WorkID>;
}

export interface NewDisk {
  readonly diskBytes: number;

  // whether the clone needs the files to stay
  readonly needsFiles: boolean;
}

export interface DriverRoom {
  readonly freeBytes: number;
  readonly totalBytes: number;
}

export interface ReceiveLimits {
  readonly maxBytes: number;
  readonly diskBytes: number;
  readonly signal?: AbortSignal;
}

// A form of the driver's own for sending whole files. "receive" checks the head before it writes and
// the result after, and leaves a whole stage or none.
export interface DiskStreams {
  readonly form: string;
  readonly estimateBytes: (files: FilesID) => Promise<number>;
  readonly openSend: (files: FilesID) => Promise<Bytes>;
  readonly receive: (work: WorkID, body: Bytes, limits: ReceiveLimits) => Promise<void>;
}

export interface DiskDriver {
  // Mounts, and clears what a cut left. It keeps every stage of open work, and neither renames nor
  // removes one.
  readonly start: (live: LiveNames) => Promise<void>;

  // lists the storage, then calls readLive once, then removes
  readonly sweep: (readLive: () => Promise<LiveNames>, request: SweepRequest) => Promise<Swept>;
  readonly resolveDisk: (id: ImpID) => string;

  // clones, and never copies in silence
  readonly createDisk: (id: ImpID, files: FilesID) => Promise<NewDisk>;
  readonly removeDisk: (id: ImpID) => Promise<void>;

  // staging again replaces a part-made stage
  readonly stageDisk: (work: WorkID, files: FilesID) => Promise<StageMark>;

  // also drops the disk that a swap of this work replaced
  readonly dropStage: (work: WorkID) => Promise<void>;

  // Puts the stage with this mark in place of the disk. When the stage is gone, the mark tells the new
  // disk from the old one.
  readonly swapDisk: (id: ImpID, work: WorkID, mark: StageMark) => Promise<Swap>;

  // null when the disk is missing
  readonly readDiskBytes: (id: ImpID) => Promise<number | null>;

  // Creation can extend a blank file. An empty disk on an existing imp means data loss.
  readonly growDisk: (id: ImpID, bytes: number, purpose?: 'create' | 'resize') => Promise<void>;

  // the guest may be frozen, so this never queues behind a sweep
  readonly captureDisk: (id: ImpID, work: WorkID) => Promise<void>;

  // "writer" is the imp whose VM writes there: a jailed one reaches only its own imp's folder
  readonly openStage: (work: WorkID, base: FilesID | null, writer: ImpID | null) => Promise<string>;
  readonly commitStage: (work: WorkID, files: FilesID) => Promise<void>;
  readonly removeFiles: (files: FilesID) => Promise<void>;
  readonly openFiles: (
    ids: readonly FilesID[],
    folder: string | null,
  ) => Promise<() => Promise<void>>;

  // Marks memory, beside its files, as run past by a guest. The mark outlives a database that is put
  // back from an older copy. Memory with a mark never wakes again.
  readonly markMemoryUsed: (files: FilesID) => Promise<void>;

  // for a guest that was loaded and never ran
  readonly clearMemoryMark: (files: FilesID) => Promise<void>;
  readonly isMemoryUsed: (files: FilesID) => Promise<boolean>;
  readonly readRoom: () => Promise<DriverRoom>;
  readonly measureUse: (() => Promise<DiskUse>) | null;
  readonly streams: DiskStreams | null;
}

export type DiskOperations = Pick<
  DiskDriver,
  | 'resolveDisk'
  | 'createDisk'
  | 'stageDisk'
  | 'swapDisk'
  | 'dropStage'
  | 'readDiskBytes'
  | 'growDisk'
  | 'captureDisk'
  | 'commitStage'
  | 'removeFiles'
  | 'markMemoryUsed'
  | 'isMemoryUsed'
  | 'clearMemoryMark'
  | 'readRoom'
>;

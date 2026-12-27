import type { Refused } from '@impz/daemon/host/core/refused';
import type { Bytes, FilesID, ImpID, Json, Stop, Trx } from '@impz/daemon/host/core/types';

declare const holderBrand: unique symbol;

// Who keeps saved files: a feature and a key of its own. Only openHolds makes one, so no feature
// drops what another keeps, and a feature finds its own again after a crash.
export type Holder = string & { readonly [holderBrand]: true };

// One reason to keep files. A holder uses each label once, so a label is also a name. Without a
// label it may hold any number of files.
export interface Hold {
  readonly holder: Holder;
  readonly label?: string;
}

export interface FilePaths {
  readonly disk: string;

  // a folder; null when there is no memory
  readonly memory: string | null;

  // The drive that a wake of this memory needs. In a stage it is where to write that drive, and null
  // when this host has it.
  readonly systemDrive: string | null;
}

// What a wake needs besides the memory itself. The core writes it and reads it, and refuses one that
// it can't read. To a feature it is a value to pass on.
export type MemoryNotes = Json;

export interface SavedHold {
  readonly feature: string;
  readonly key: string;
  readonly label?: string;
}

export interface SavedFiles {
  readonly id: FilesID;
  readonly kind: string;

  // the imp whose disk it was; null for files that no imp made, such as an image
  readonly origin: ImpID | null;

  // At the capture, the imp was new and its guest had no identity of its own yet. Whoever sends the
  // files or backs them up carries this beside "origin".
  readonly wasPending: boolean;
  readonly diskBytes: number;
  readonly memory: MemoryNotes | null;
  readonly createdAtMs: number;
  readonly digest: string | null;

  // The row is here and the files are gone, as after an older database was put back. The core looks
  // at each start and before each use.
  readonly isMissing: boolean;

  // to show, and not to drop
  readonly holds: readonly SavedHold[];
}

export interface NewFiles {
  readonly kind: string;
  readonly hold: Hold;

  // a fetch keeps the ID and proves the digest
  readonly id?: FilesID;
  readonly digest?: string;

  // the folder starts as a clone of these, so unchanged blocks are shared
  readonly base?: FilesID;

  // a fetch and a restored backup keep both from the files that they bring
  readonly origin?: ImpID;
  readonly wasPending?: boolean;
  readonly createdAtMs?: number;

  // memory comes along, with the notes that its host sent
  readonly memory?: MemoryNotes;
  readonly roomBytes: number;
}

export interface StagePaths extends FilePaths {
  // Takes a stream that Files.streams gave on a host with the same form, in place of writing the
  // disk. null when this disk driver has no such form.
  readonly receive: ((body: Bytes, maxBytes: number) => Promise<void>) | null;
}

export interface FilesFilter {
  readonly id?: FilesID;
  readonly origin?: ImpID;
  readonly holder?: Holder;
  readonly label?: string;
  readonly kind?: string;
}

export interface OpenedFiles {
  readonly paths: ReadonlyMap<FilesID, FilePaths>;
  readonly close: () => Promise<void>;
}

export interface FileStream {
  // a bound, for the room that the other host needs
  readonly maxBytes: number;
  readonly body: Bytes;
}

export interface FileStreams {
  readonly form: string;

  // the same files give the same bytes each time
  readonly open: (id: FilesID) => Promise<FileStream>;
}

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

export interface DiskRoom {
  readonly freeBytes: number;
  readonly totalBytes: number;

  // what work under way holds, and what the operator keeps free
  readonly reservedBytes: number;
}

export interface HostDiskUse {
  readonly room: DiskRoom;

  // for lists: measured in the background, so it may be a while old; null before the first
  readonly imps: DiskUse | null;
}

export type WriteStage = (
  to: StagePaths,
  growRoom: (bytes: number) => Promise<void>,
) => Promise<void>;

// saved files: a disk that never changes, with or without the memory that goes with it
export interface Files {
  // Runs "write" on a staging folder. The files, their row, the hold and the rows of "also" appear
  // together or not at all.
  readonly createFiles: (
    files: NewFiles,
    write: WriteStage,
    also?: (trx: Trx) => Promise<Refused | null>,
  ) => Promise<SavedFiles | Refused>;
  readonly listFiles: (filter: FilesFilter, trx?: Trx) => Promise<readonly SavedFiles[]>;

  // Held files are never removed. A hold taken twice changes nothing.
  readonly holdFiles: (trx: Trx, id: FilesID, hold: Hold) => Promise<Refused | null>;

  // with no label, every hold of that holder; with no ID, on all files
  readonly dropFiles: (trx: Trx, hold: Hold, id?: FilesID) => Promise<void>;

  // read-only paths under a folder that the caller picks, or anywhere when it doesn't care
  readonly openFiles: (ids: readonly FilesID[], folder?: string) => Promise<OpenedFiles>;

  // waits until each has its digest
  readonly sealFiles: (ids: readonly FilesID[], signal: Stop) => Promise<readonly SavedFiles[]>;

  // room for work that ends in no saved files, such as an upload
  readonly withRoom: <T>(bytes: number, work: () => Promise<T>) => Promise<T | Refused>;

  // the disk as one stream in the disk driver's own form, such as ZFS's
  readonly streams: FileStreams | null;

  // Removes at once what nobody holds. Files and disks that no row names are only listed, unless
  // "removesUnknown". A dry run removes nothing.
  readonly sweep: (request: SweepRequest) => Promise<Swept>;
  readonly readDiskUse: () => Promise<HostDiskUse>;
}

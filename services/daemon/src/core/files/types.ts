import type { Artifacts } from '../../platform/db/db';
import type {
  SweepRequest as DiskSweepRequest,
  DiskUse,
  ReceiveLimits,
  Swept,
} from '../drivers/disk/types';
import type { Refused } from '../tables/refused';
import type { Bytes, FilesID, ImpID, Json, Trx } from '../tables/types';

export type Holder = string & { readonly filesHolder: true };

export interface Hold {
  readonly holder: Holder;
  readonly label?: string;
}

export interface Holds {
  readonly buildHolder: (key: string) => Holder;
}

export interface FilePaths {
  readonly disk: string;
  readonly memory: string | null;
  readonly systemDrive: string | null;
}

interface StagePaths extends FilePaths {
  readonly receive: ((body: Bytes, limits: ReceiveLimits) => Promise<void>) | null;
}

export type WriteStage = (
  paths: StagePaths,
  growRoom: (bytes: number, signal?: AbortSignal) => Promise<void>,
) => Promise<void>;

export interface SavedHold {
  readonly feature: string;
  readonly key: string;
  readonly label?: string;
}

export interface SavedFiles {
  readonly id: FilesID;
  readonly kind: Artifacts['kind'];
  readonly origin: ImpID | null;
  readonly wasPending: boolean;
  readonly diskBytes: number;
  readonly memory: Json;
  readonly createdAtMs: number;
  readonly digest: string | null;
  readonly isMissing: boolean;
  readonly holds: readonly SavedHold[];
}

interface NewFiles {
  readonly kind: Artifacts['kind'];
  readonly hold: Hold;
  readonly id?: FilesID;
  readonly digest?: string;
  readonly base?: FilesID;
  readonly origin?: ImpID;
  readonly wasPending?: boolean;

  // the length that a checkpoint's row states, where it is not read from the disk
  readonly diskBytes?: number;
  readonly createdAtMs?: number;
  readonly memory?: Json;
  readonly roomBytes: number;
}

export interface FilesFilter {
  readonly id?: FilesID;
  readonly origin?: ImpID;
  readonly holder?: Holder;
  readonly label?: string;
  readonly kind?: Artifacts['kind'];
}

interface OpenedFiles {
  readonly paths: ReadonlyMap<FilesID, FilePaths>;
  readonly close: () => Promise<void>;
}

interface FileStreams {
  readonly form: string;
  readonly open: (id: FilesID) => Promise<{ readonly maxBytes: number; readonly body: Bytes }>;
}

interface SweepRequest extends DiskSweepRequest {
  readonly onlyTracked?: true;
}

interface HostDiskUse {
  readonly room: {
    readonly freeBytes: number;
    readonly totalBytes: number;
    readonly reservedBytes: number;
  };
  readonly imps: DiskUse | null;
}

export interface Files {
  readonly createFiles: (
    request: NewFiles,
    write: WriteStage,
    also?: (trx: Trx) => Promise<Refused | null>,
  ) => Promise<SavedFiles | Refused>;
  readonly listFiles: (filter: FilesFilter, trx?: Trx) => Promise<readonly SavedFiles[]>;
  readonly holdFiles: (trx: Trx, id: FilesID, hold: Hold) => Promise<Refused | null>;
  readonly dropFiles: (trx: Trx, hold: Hold, id?: FilesID) => Promise<void>;
  readonly openFiles: (ids: readonly FilesID[], folder?: string) => Promise<OpenedFiles>;
  readonly sealFiles: (
    ids: readonly FilesID[],
    signal: AbortSignal,
  ) => Promise<readonly SavedFiles[]>;
  readonly withRoom: <T>(bytes: number, work: () => Promise<T>) => Promise<T | Refused>;
  readonly streams: FileStreams | null;
  readonly sweep: (request: SweepRequest) => Promise<Swept>;
  readonly readDiskUse: () => Promise<HostDiskUse>;
}

interface KeptSecretDirectory {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;

  readonly createdAt: Date | null;
  readonly files: readonly string[];
}

export interface KeptSecretFiles {
  readonly listKept: () => KeptSecretDirectory[];
  readonly removeKept: (name: string) => void;
}

interface StoredFilePaths {
  readonly key: string;
  readonly hasMemory: boolean;
  readonly systemDriveDigest: string | null;
}

export interface StageFileRequest extends StoredFilePaths {
  readonly id: FilesID;
  readonly roomBytes: number;
  readonly finalKey: string;
  readonly baseKey: string | null;
  readonly kind: Artifacts['kind'];
  readonly meta: Json;
  readonly seals: boolean;
}

export interface StagedFile {
  readonly diskBytes: number;
  readonly sizeBytes: number;
  readonly parts: readonly ('disk' | 'mem' | 'vmstate')[];
  readonly digest: string | null;
  readonly partDigests: string | null;
  readonly commit: () => Promise<void>;
}

export interface FileStorage {
  readonly stage: (
    request: StageFileRequest,
    write: WriteStage,
    growRoom: (bytes: number, writtenBytes: number) => Promise<void>,
  ) => Promise<StagedFile>;
  readonly remove: (key: string) => Promise<void>;
  readonly probeKey: (key: string) => Promise<boolean>;
  readonly readDiskBytes: (key: string) => Promise<number | null>;

  // Reads the files into their digest. It leaves out the digest of the base, because whether a disk
  // has a base here says nothing of its bytes, and a copy on another host may have none.
  readonly prove: (
    request: StoredFilePaths & Pick<StageFileRequest, 'kind' | 'meta'>,
    signal: AbortSignal,
  ) => Promise<string>;
  readonly open: (
    files: StoredFilePaths,
    folder?: string,
  ) => Promise<{ readonly paths: FilePaths; readonly close: () => Promise<void> }>;
  readonly streams: null | {
    readonly form: string;
    readonly open: (key: string, close: () => Promise<void>) => ReturnType<FileStreams['open']>;
  };
}

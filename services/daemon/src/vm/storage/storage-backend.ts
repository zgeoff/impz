import type { DiskDriver } from '../../core/drivers/disk/types';
import type { StreamedCommand } from '../../platform/process/command-runner';
import type { StorageBackendKind } from '../vm-config';
import type { FilePart } from './artifacts/types';
import type { ImpPaths } from './build-imp-paths';

export type DiskSource =
  | { readonly kind: 'artifact'; readonly key: StorageKey }
  | { readonly kind: 'imp'; readonly impId: string }
  | { readonly kind: 'empty' };

// An artifact the backup or the move names by its own id and by the key of its files.
export interface KeyedId {
  readonly id: string;
  readonly key: StorageKey;
}

// A checkpoint of the imp that a removal looks at. A pinned one outlives the imp's disk.
export interface RemovedCheckpoint extends KeyedId {
  readonly isPinned: boolean;
}

export interface KeyedDigest {
  readonly digest: string;
  readonly key: StorageKey;
}

interface BackupTreeRequest {
  readonly imps: readonly {
    readonly impId: string;
    readonly key: StorageKey;
    readonly checkpoints: readonly KeyedId[];
  }[];
  readonly images: readonly KeyedDigest[];
}

export interface BackupTree {
  readonly impIds: ReadonlySet<string>;
  readonly checkpointIds: ReadonlySet<string>;
  readonly imageDigests: ReadonlySet<string>;
  readonly close: () => Promise<void>;
}

export interface StorageUsage {
  readonly usedBytes: number;
  readonly availableBytes: number;
}

export interface ImpDiskUsage {
  readonly exclusiveBytes: number;
  readonly sharedBytes: number;
  readonly isUpperBound: boolean;
}

/* @internal */
// One imp for the usage measure: its checkpoints, and the sleep artifacts that hold its memory
export interface ImpUsageRequest {
  readonly impId: string;
  readonly checkpointIds: readonly string[];
  readonly sleepKeys: readonly string[];
}

export interface DiskUsageReport {
  readonly imps: ReadonlyMap<string, ImpDiskUsage>;
  readonly isPartial: boolean;
}

export interface LiveStorage {
  readonly impIds: ReadonlySet<string>;
  readonly checkpointIds: ReadonlySet<string>;
  readonly imageDigests: ReadonlySet<string>;

  // the storage key of every new artifact's row, in any state, and each key whose files are in
  // place before their row
  readonly artifactKeys: ReadonlySet<string>;

  // the folder name of each boot template that an older impd built and a row names
  readonly templateKeys: ReadonlySet<string>;

  // the operations that are queued or running, whose staging the sweep never touches
  readonly openOperationIds: ReadonlySet<string>;
}

export interface DroppedStorage {
  readonly kind: 'imp' | 'checkpoint' | 'image' | 'snapshot' | 'memory' | 'artifact';
  readonly id: string;
}

export interface OrphanStorage {
  readonly kind: 'imp' | 'image' | 'memory' | 'checkpoint' | 'artifact';
  readonly id: string;
  readonly location: string;
  readonly bytes: number;
  readonly createdAt: Date | null;
  readonly snapshots: readonly string[];
}

export interface SweepOptions {
  readonly isDryRun: boolean;
  readonly isOrphans: boolean;

  // runs once, after the sweep has its list and the live names and before its first removal; a dry
  // run runs it too, at the same point
  readonly beforeDrop?: (() => Promise<unknown>) | undefined;
}

export interface SweepResult {
  readonly dropped: readonly DroppedStorage[];
  readonly kept: readonly OrphanStorage[];
}

// the files of a move's checkpoints, in the order asked, readable until `close`
export interface MoveSource {
  readonly checkpointPaths: readonly string[];
  readonly close: () => Promise<void>;
}

export interface DiskOrigin {
  readonly impId: string;
  readonly checkpointId: string;
}

// Unique per artifact: a new artifact's ID, so two artifacts with the same bytes never share files.
// A name that starts with `new-` is a staged artifact that its operation has not committed.
export type StorageKey = string;

export type PartState = 'present' | 'missing' | 'unreadable';

// A full `zfs send` stream to receive as a new artifact: the staging key that the receive makes its
// dataset under, the artifact it becomes, the bound on both the stream's bytes and the staging
// dataset's space, and the length that the stream's disk image must have.
export interface StreamReceive {
  readonly stageKey: StorageKey;
  readonly artifactId: string;
  readonly quotaBytes: number;
  readonly diskBytes: number;
  readonly signal?: AbortSignal;
}

// The `zfs send` streams of new artifacts, which only a ZFS backend has.
export interface ArtifactStreams {
  // what a full `zfs send` of the imp's disk as it is now takes, by `zfs send -nP`
  readonly estimateDisk: (impId: string) => Promise<number>;

  // One full `zfs send` of the artifact's `@base`, with no flags, made first when it has none. The
  // snapshot lives as long as the artifact, so each send reads the same bytes.
  readonly openSend: (key: StorageKey) => Promise<StreamedCommand>;

  readonly estimateArtifact?: (key: StorageKey) => Promise<number>;
  readonly openReceived?: (
    stageKey: StorageKey,
    artifactId: string,
  ) => Promise<{
    readonly directory: string;
    readonly close: () => Promise<void>;
  }>;

  // Refuses a begin record of anything but one full filesystem stream before `zfs recv` sees a byte,
  // and a received dataset that is not one filesystem with one regular `rootfs.ext4` of the length
  // asked. A refusal or a failure removes the staging dataset.
  readonly receive: (request: StreamReceive, body: ReadableStream<Uint8Array>) => Promise<void>;

  // Moves a received dataset to the artifact's key. A rerun finds it moved.
  readonly commit: (stageKey: StorageKey, artifactId: string) => Promise<void>;
  readonly probeStaged: (stageKey: StorageKey, artifactId: string) => Promise<boolean>;
}

export type DiskStages = Pick<DiskDriver, 'stageDisk' | 'swapDisk' | 'dropStage'>;

export interface StorageBackend extends DiskStages {
  readonly kind: StorageBackendKind;
  readonly start: (live: LiveStorage) => Promise<void>;

  // Lists the storage first, and calls `readLive` once after it. Storage that work makes later is
  // not in the list, so the sweep can run beside all other work.
  readonly dropUnnamed: (
    readLive: () => Promise<LiveStorage>,
    options: SweepOptions,
  ) => Promise<SweepResult>;

  readonly resolveImpPaths: (impId: string) => ImpPaths;
  readonly openMoveSource: (checkpoints: readonly KeyedId[]) => Promise<MoveSource>;

  readonly createImpDisk: (impId: string, source: DiskSource) => Promise<void>;

  // Takes the imp's disk and every checkpoint of a migrated key that it holds; a new artifact's
  // files are the retention's to remove. A pinned checkpoint of a migrated key stays readable at
  // its key.
  readonly removeImpDisk: (
    impId: string,
    checkpoints: readonly RemovedCheckpoint[],
  ) => Promise<void>;

  // The checkpoints that imps' disks were cloned from, as the backend knows them. A disk that
  // cloned its files has no origin to name.
  readonly readDiskOrigins: () => Promise<readonly DiskOrigin[]>;

  readonly openBackupTree: (request: BackupTreeRequest) => Promise<BackupTree>;

  readonly openArtifactTree: (key: StorageKey, base?: StorageKey) => Promise<string>;

  readonly readCloneAllocation?: (
    key: StorageKey,
    paths: readonly string[],
  ) => Promise<number | null>;

  readonly writeArtifactTree: (
    key: StorageKey,
    write: (directory: string) => Promise<void>,
    base?: StorageKey,
  ) => Promise<number>;

  // the caller holds the imp's freeze, so the copy is crash-consistent
  readonly captureArtifactDisk: (
    key: StorageKey,
    impId: string,
    signal?: AbortSignal,
  ) => Promise<number>;

  // Moves a staged artifact to its key, or a sleep's staging folder to the new sleep artifact's
  // key. A rerun finds the move done.
  readonly renameArtifact: (from: StorageKey, to: StorageKey) => Promise<void>;

  // Makes a sleep's staging folder in the imp's snapshot folder, where its jail can write, and
  // returns its path. A folder that exists stays as it is.
  readonly openStage: (key: StorageKey) => Promise<string>;

  // Copies the `mem` part of one artifact into a sleep's staging folder, sharing blocks when the
  // filesystem can and keeping holes: the base that a diff sleep builds on.
  readonly cloneMemory: (from: StorageKey, to: StorageKey) => Promise<void>;

  // the path of a part's file, read at the artifact's own mount point on every backend
  readonly openPart: (key: StorageKey, part: FilePart) => Promise<string>;
  readonly removeArtifact: (key: StorageKey) => Promise<void>;

  // Stats the path that `openPart` returns, so it follows each layout the backend reads. A key the
  // backend cannot parse or place counts as missing, and the call never throws.
  readonly readPartState: (key: StorageKey, part: FilePart) => Promise<PartState>;

  // the keys of the new artifacts' files that start with the prefix, so a caller that stages under
  // a prefix finds its staging with no list of its own
  readonly readArtifactKeys: (prefix: string) => Promise<string[]>;

  // a ZFS backend's `zfs send` streams of artifacts; another backend has none
  readonly streams?: ArtifactStreams;

  readonly readUsage: () => Promise<StorageUsage>;
  readonly readWarnings: () => readonly string[];
  readonly measureUsage: (imps: readonly ImpUsageRequest[]) => Promise<DiskUsageReport>;
  readonly stop: () => Promise<void>;
}

// ZFS keeps a deleted checkpoint's snapshot while a fork's clone depends on it, so its id stays
// taken and the caller picks another.
export class CheckpointIdTakenError extends Error {
  override name = 'CheckpointIdTakenError';

  constructor(checkpointId: string) {
    super(`a snapshot named ${checkpointId} exists already`);
  }
}

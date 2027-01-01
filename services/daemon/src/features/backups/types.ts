import type { BackupRestore, GuestArch } from '@impz/api';
import type { TryResult } from '@impz/shared/limits/keyed-mutex';
import type { RunCreateRequest } from '../../core/create/types';
import type { ImpCopy } from '../../core/definition/export-imp';
import type { FetchFiles, HostPart, SavedHostPart } from '../../core/definition/host-part';
import type { Left } from '../../core/definition/types';
import type { Files, Hold } from '../../core/files/types';
import type { Transactions } from '../../core/tables/create-transactions';
import type { ImpID, Json, Log, Trx } from '../../core/tables/types';
import type { HeldRecord } from '../../core/turns/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase, ImpQueries, OpenImpDatabase } from '../../platform/db/open-database';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { AbsentImage, ImageRecord } from '../../services/images/storage/image-record';
import type { BackupManifest, SavedDisk } from './backup-manifest';
import type { buildRestoredInput } from './build-restored-input';
import type { BackupStateFile } from './create-backup-state';
import type { Restic } from './restic';

// the files and folders of backups on this host
interface BackupPaths {
  readonly directoryPath: string;

  // what a run uploads
  readonly tree: string;
  readonly cache: string;
  readonly state: string;

  // what a restore has downloaded
  readonly restoreDir: string;
}

// where each file sits in the tree that a run uploads
interface BackupLayout {
  readonly manifest: string;
  readonly database: string;
  readonly buildDisk: (impID: string) => string;
  readonly buildCheckpointDisk: (impID: string, checkpointID: string) => string;
  readonly buildImageDir: (digest: string) => string;
}

// what the disks of a run became in the tree; a file that the host has lost is in none of them
export interface BackupTree {
  readonly impIds: ReadonlySet<string>;
  readonly checkpointIds: ReadonlySet<string>;
  readonly imageDigests: ReadonlySet<string>;
  readonly close: () => Promise<void>;
}

interface TreeFile {
  readonly key: string;
}

interface TreeRequest {
  readonly imps: readonly (TreeFile & {
    readonly impId: string;
    readonly checkpoints: readonly (TreeFile & { readonly id: string })[];
  })[];
  readonly images: readonly (TreeFile & { readonly digest: string })[];
}

export interface BackupStorage {
  readonly kind: 'xfs' | 'zfs';

  // puts the disks in the tree, without a copy of their blocks
  readonly openBackupTree: (request: TreeRequest) => Promise<BackupTree>;
}

export interface BackupRoom {
  // refuses when the disk has no room for `bytes`
  readonly requireRoom: (bytes: number) => Promise<void>;
  readonly withRoom: <T>(bytes: number, work: () => Promise<T>) => Promise<T>;
}

// what this host does for backups besides its imps
export interface BackupPorts {
  readonly paths: BackupPaths;
  readonly layout: BackupLayout;
  readonly guestArch: GuestArch;

  // the log of backups, or of the backup of one imp
  readonly buildLog: (impName?: string) => Log;

  // the code that a caller reads from an error of another part; null for an internal error
  readonly readErrorCode: (error: unknown) => string | null;
  readonly buildDigestTag: (digest: string) => string;
  readonly writeFileDurably: (path: string, content: string) => void;

  // writes the blocks of `target` that differ from those of `source`
  readonly writeChangedBlocks: (source: string, target: string) => Promise<unknown>;
}

export interface BackupProgress {
  readonly intervalMs: number;

  // when the last run that worked ended, or impd's start when none ever did
  lastSuccessMs: number;

  // null once a run works
  failure: { readonly code: string | null } | null;
}

// A disk that a backup holds. A backup of version 1 can lack how much of the disk is in use.
export interface RestorableDisk extends Omit<SavedDisk, 'usedBytes'> {
  readonly usedBytes: number | null;
}

// what the part of images says about one image, under one of its names
export interface SavedImage {
  readonly filesID: string;
  readonly name: string;
  readonly digest: string;
  readonly arch: GuestArch;
}

export interface SavedImages extends SavedHostPart {
  readonly images: readonly SavedImage[];

  // Brings back one image for one imp, and answers what it could not bring.
  readonly restoreImage: (image: SavedImage, fetch: FetchFiles) => Promise<readonly Left[]>;
}

export interface BackupHostParts {
  readonly images: HostPart<SavedImages>;

  // the parts with no files, in the order that a restore brings them back
  readonly others: readonly HostPart[];
}

// saved files that a part names, which the run holds until its upload has ended
export interface HeldPartFile {
  readonly id: string;

  // names their folder in the backup
  readonly digest: string;
  readonly storageKey: string;
  readonly origin: string | null;
  readonly createdAtMs: number;
}

export interface HeldPart {
  readonly value: Json;
  readonly files: readonly HeldPartFile[];
}

export interface HeldHostParts {
  readonly images: readonly SavedImage[];
  readonly parts: Readonly<Record<string, HeldPart>>;
}

export interface SavedPart {
  readonly name: string;
  readonly saved: SavedHostPart;
}

export interface RestoreManifest {
  readonly imps: readonly RestorableImp[];
  readonly images: SavedImages;
  readonly imageFiles: readonly RestorableDisk[];

  // what the other parts of the host saved, by name
  readonly partValues: Readonly<Record<string, Json>>;

  // left out for good, because each was made with backup off
  readonly excluded: readonly LeftOutImp[];

  // left out of this backup alone
  readonly skipped: BackupManifest['skipped'];

  // the copy of the database of a version 1 backup, the one place where it keeps tokens and secrets
  readonly legacyDatabase: { readonly path: string; readonly sizeBytes: number } | null;
}

// The image an imp was made from. A missing one was on the host, and the backup says nothing about
// it; an absent one wasn't on the host either.
export type SavedImageRef =
  | { readonly kind: 'saved'; readonly image: SavedImage }
  | { readonly kind: 'missing' }
  | { readonly kind: 'absent' };

// An imp of a backup, as a restore reads it from a manifest of any version
export interface RestorableImp {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
  readonly servicePorts: ServicePorts;
  readonly copy: ImpCopy<'kept'>;
  readonly image: SavedImageRef;
  readonly disk: RestorableDisk;

  // oldest first
  readonly checkpoints: readonly RestorableCheckpoint[];
}

interface RestorableCheckpoint {
  readonly label: string | null;
  readonly disk: RestorableDisk;
}

export interface LeftOutImp {
  // null in a backup of version 1 from before it recorded the ID and the project
  readonly id: string | null;
  readonly project: string | null;
  readonly name: string;
}

export type RestoredImp = BackupRestore['imps'][number];

export type SkippedGrant = BackupRestore['skippedGrants'][number];

export type LoweredCpuLimit = NonNullable<BackupRestore['loweredCpuLimits']>[number];

type RestoredInput = ReturnType<typeof buildRestoredInput>['input'];

interface RestoredCreate extends Omit<RestoredInput, 'image'> {
  readonly image: AbsentImage | ImageRecord;
  readonly networks: readonly string[];
  readonly makesNetworks: true;
  readonly diskFiles: { readonly id: string; readonly diskBytes: number };
  readonly onInserted: (trx: ImpTransaction, created: ImpRecord) => Promise<void>;
}

export interface RestoredFilesDeps extends Pick<BackupPorts, 'writeChangedBlocks'> {
  readonly files: Pick<Files, 'createFiles' | 'listFiles'>;
  readonly restic: Pick<Restic, 'restore'>;

  // keeps the downloaded files of the imp that is being restored; the next start drops it
  readonly restoreHold: Hold;
}

type KeptParts = ImpCopy<'kept'>['parts'];

type KeptGrants = NonNullable<KeptParts['grants']>;

interface BackupPolicies {
  readonly readCopied: (
    path: 'kept',
    id: string,
    trx: Trx,
  ) => Promise<KeptParts['network-policy'] | null>;
}

// the parts of the host and of an imp that a backup takes from the services that keep them
export interface BackupPartDeps {
  readonly hostParts: BackupHostParts;
  readonly checkpoints: BackupCheckpoints;
  readonly grants: BackupGrants;
  readonly policies: BackupPolicies;
  readonly readCopiedParts: RestoreDeps['readCopiedParts'];
}

interface BackupGrants {
  readonly readCopied: (path: 'kept', id: ImpID, trx: Trx) => Promise<KeptGrants | null>;

  // in the transaction that writes the imp's row; answers what this host refuses
  readonly writeCopied: (
    trx: ImpTransaction,
    impID: string,
    copied: KeptGrants,
  ) => Promise<readonly Omit<SkippedGrant, 'imp'>[]>;
}

export interface SavedCheckpoint {
  readonly id: string;
  readonly label: string | null;
  readonly createdAt: Date;
  readonly diskBytes: number;
  readonly storageKey: string;

  // the imp whose disk it holds, and whether that imp still waited for a new identity
  readonly identity?: { readonly origin: string; readonly wasPending: boolean } | undefined;
}

interface BackupCheckpoints {
  // oldest first
  readonly readCopied: (
    path: 'kept',
    db: ImpQueries,
    impID: string,
  ) => Promise<readonly SavedCheckpoint[]>;

  // makes restored files a checkpoint of the imp, in the transaction that writes the imp's row
  readonly writeCopied: (
    trx: ImpTransaction,
    impID: string,
    checkpoint: Pick<SavedCheckpoint, 'id' | 'label'>,
    atMs: number,
  ) => Promise<void>;
}

export interface RestoredImpDeps extends RestoredFilesDeps, Pick<BackupPorts, 'buildLog'> {
  readonly db: ImpDatabase;
  readonly imps: {
    readonly readCpuHost: () => { readonly hostCpus: number };
  };
  readonly requireCreatable: (input: RestoredInput) => Promise<void>;
  readonly runCreate: (request: Readonly<RunCreateRequest<RestoredCreate>>) => Promise<ImpRecord>;
  readonly files: Pick<Files, 'createFiles' | 'dropFiles' | 'listFiles'>;
  readonly transactions: Pick<Transactions, 'transact'>;
  readonly grants: Pick<BackupGrants, 'writeCopied'>;
  readonly checkpoints: Pick<BackupCheckpoints, 'writeCopied'>;

  // the image here that has the digest, whatever its name is by now
  readonly readImage: (
    image: Pick<SavedImage, 'digest' | 'name'>,
  ) => Promise<ImageRecord | undefined>;
}

export interface RestoredImage {
  // the image that is here; undefined for one that isn't, as the imp's disk is whole without it
  readonly saved: SavedImage | undefined;
  readonly name: string;
  readonly arch: GuestArch;
}

// who asked for a piece of work, and how it ends early
export interface BackupCall {
  // Runs once the work's turn has come. It rejects when the caller may no longer ask.
  readonly requireLive: () => Promise<unknown>;

  // once it is aborted, the work ends at the next place where it can stop
  readonly signal: AbortSignal;
}

export interface RestoreInput {
  readonly name?: string | undefined;
  readonly all?: boolean | undefined;
  readonly at?: Date | undefined;
  readonly as?: string | undefined;
  readonly merge?: boolean | undefined;
}

export type BackupImps = RestoreDeps['imps'] & {
  readonly tryWithImp: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
  ) => Promise<TryResult<T>>;
};

export interface RestoreDeps
  extends
    Omit<RestoredImpDeps, 'readImage'>,
    Pick<BackupPorts, 'buildDigestTag' | 'guestArch' | 'layout' | 'paths'> {
  readonly openDatabase: OpenImpDatabase;
  readonly imps: RestoredImpDeps['imps'] & {
    // throws for a name that impd keeps for itself
    readonly requireFreeName: (
      name: string,
      project: string | null,
      servicePorts: ServicePorts,
    ) => void;
  };
  readonly hostParts: BackupHostParts;

  // the parts without files that a copy of the database holds, by name
  readonly readCopiedParts: (copy: ImpDatabase) => Promise<Readonly<Record<string, Json>>>;
  readonly restic: Pick<Restic, 'unlock' | 'listSnapshots' | 'dump' | 'restore'>;
  readonly diskBudget: Pick<BackupRoom, 'withRoom'>;
  readonly now: () => Date;
  readonly state: BackupStateFile;
}
